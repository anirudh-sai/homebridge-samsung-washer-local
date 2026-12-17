'use strict';

const path = require('path');
const http = require('http');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');
const readline = require('readline');

const PLUGIN_NAME = 'homebridge-samsung-washer-local';
const PLATFORM_NAME = 'SamsungWasherLocal';

let hap;

// ---- custom characteristics (for the Stream Deck panel to read) -----------
// Stable UUIDs under a private namespace; values are plain strings/ints.
function defineCustom(Characteristic) {
  function make(displayName, uuid, format, extra) {
    class C extends Characteristic {
      constructor() {
        super(displayName, uuid, Object.assign({
          format,
          perms: [Characteristic.Perms.PAIRED_READ, Characteristic.Perms.NOTIFY],
        }, extra || {}));
        this.value = this.getDefaultValue();
      }
    }
    C.UUID = uuid;
    return C;
  }
  const F = hap.Formats;
  return {
    CycleState: make('Washer State', 'b9a1e6c0-0001-4a10-9b00-7f3a1b2c0001', F.STRING),
    CycleName: make('Washer Cycle', 'b9a1e6c0-0002-4a10-9b00-7f3a1b2c0002', F.STRING),
    Progress: make('Washer Progress', 'b9a1e6c0-0003-4a10-9b00-7f3a1b2c0003', F.STRING),
    ProgressPct: make('Washer Progress %', 'b9a1e6c0-0004-4a10-9b00-7f3a1b2c0004', F.UINT8, {
      unit: hap.Units.PERCENTAGE, minValue: 0, maxValue: 100, minStep: 1,
    }),
    SpinLevel: make('Washer Spin', 'b9a1e6c0-0005-4a10-9b00-7f3a1b2c0005', F.STRING),
    RemainingMin: make('Washer Remaining Min', 'b9a1e6c0-0006-4a10-9b00-7f3a1b2c0006', F.UINT16, {
      minValue: 0, maxValue: 1440, minStep: 1,
    }),
  };
}

// states that mean "a cycle is actively running"
const RUN_STATES = new Set(['run', 'running', 'active']);
// states that mean "cycle finished, laundry waiting"
const DONE_STATES = new Set(['end', 'finish', 'finished', 'complete', 'completed']);

module.exports = (api) => {
  hap = api.hap;
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, SamsungWasherPlatform);
};

class SamsungWasherPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.api = api;
    this.config = config || {};
    this.name = this.config.name || 'Washer';

    this.pyDir = path.join(__dirname, '..', 'python');
    // Kept outside the plugin folder, so they survive plugin updates.
    this.dataDir = path.join(api.user.storagePath(), 'samsung-washer-local');
    const certDir = this.config.certDir || path.join(this.dataDir, 'certs');
    this.opts = {
      host: this.config.host,
      certDir,
      cert: this.config.cert || path.join(certDir, 'client_fullchain.pem'),
      key: this.config.key || path.join(certDir, 'client.key'),
      port: this.config.port || 0,
      python: this.config.python || path.join(this.dataDir, 'venv', 'bin', 'python'),
      allowWrites: !!this.config.allowWrites,
    };
    this.statsFile = path.join(this.dataDir, 'stats.json');
    this.stats = this.loadStats();

    this.Custom = defineCustom(hap.Characteristic);
    this.accessories = [];
    this.state = {};           // latest sidecar state
    this.cmdId = 0;
    this.pending = new Map();

    if (!this.opts.host) {
      this.log.error('No "host" set for the washer; plugin idle.');
      return;
    }

    this.api.on('didFinishLaunching', () => {
      this.setupAccessory();
      this.startStatusServer();
      this.ensureSetup()
        .then(() => this.startSidecar())
        .catch((e) => this.log.error(`Setup failed: ${e.message}. Fix it and restart Homebridge.`));
    });
    this.api.on('shutdown', () => {
      this.stopSidecar();
      if (this.server) this.server.close();
    });
  }

  configureAccessory(accessory) {
    this.accessories.push(accessory);
  }

  // ---- services --------------------------------------------------------
  setupAccessory() {
    const { Service, Characteristic, uuid } = hap;
    const id = uuid.generate(PLUGIN_NAME + ':' + this.opts.host);
    let acc = this.accessories.find((a) => a.UUID === id);
    if (!acc) {
      acc = new this.api.platformAccessory(this.name, id);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
    }
    this.acc = acc;

    acc.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Samsung')
      .setCharacteristic(Characteristic.Model, this.config.model || 'WW70T502')
      .setCharacteristic(Characteristic.SerialNumber, this.opts.host);

    const svc = (type, subtype, displayName) => {
      let s = acc.getServiceById(type, subtype);
      if (!s) s = acc.addService(type, displayName, subtype);
      else s.setCharacteristic(Characteristic.Name, displayName);
      // Home names a second service of an accessory from ConfiguredName ("Switch 2"
      // without it). Set once, so a rename in Home is kept.
      if (!s.testCharacteristic(Characteristic.ConfiguredName)) {
        s.addOptionalCharacteristic(Characteristic.ConfiguredName);
        s.setCharacteristic(Characteristic.ConfiguredName, displayName);
      }
      return s;
    };

    // Running (switch, read-oriented). Turning off = pause (gated on writes).
    this.svcRunning = svc(Service.Switch, 'running', `${this.name} Running`);
    this.svcRunning.getCharacteristic(Characteristic.On)
      .onGet(() => RUN_STATES.has(String(this.state.state || '').toLowerCase()))
      .onSet((v) => this.onRunningSet(v));

    // Done (contact sensor: NOT_DETECTED = done, so Home can notify)
    this.svcDone = svc(Service.ContactSensor, 'done', `${this.name} Done`);
    this.svcDone.getCharacteristic(Characteristic.ContactSensorState)
      .onGet(() => this.doneState());

    // Remote control (occupancy: detected = RC on / commands accepted)
    this.svcRC = svc(Service.OccupancySensor, 'rc', `${this.name} Remote Control`);
    this.svcRC.getCharacteristic(Characteristic.OccupancyDetected)
      .onGet(() => (this.state.remote_control ? 1 : 0));

    // Drain/Spin: turning it on starts the Drain/Spin course (only with
    // allowWrites, Remote Control on and no cycle running). It reads on while
    // that course runs. No timer here: automate it from HomeKit if wanted.
    const oldAuto = acc.getServiceById(Service.Switch, 'autospin');
    if (oldAuto) acc.removeService(oldAuto);
    this.svcDrain = svc(Service.Switch, 'drain', `${this.name} Drain/Spin`);
    this.svcDrain.getCharacteristic(Characteristic.On)
      .onGet(() => this.drainRunning())
      .onSet((v) => this.onDrainSet(v));

    // Drum clean due (contact sensor: open = clean the drum now; Home can notify)
    this.svcDrum = svc(Service.ContactSensor, 'drumclean', `${this.name} Drum Clean Due`);
    this.svcDrum.getCharacteristic(Characteristic.ContactSensorState)
      .onGet(() => (this.care().due ? 1 : 0));

    // Time remaining (valve shows RemainingDuration while running)
    this.svcTime = svc(Service.Valve, 'time', `${this.name} Time Remaining`);
    this.svcTime.setCharacteristic(Characteristic.ValveType, 2); // generic
    this.svcTime.getCharacteristic(Characteristic.Active)
      .onGet(() => (RUN_STATES.has(String(this.state.state || '').toLowerCase()) ? 1 : 0));
    this.svcTime.getCharacteristic(Characteristic.InUse)
      .onGet(() => (RUN_STATES.has(String(this.state.state || '').toLowerCase()) ? 1 : 0));
    this.svcTime.getCharacteristic(Characteristic.RemainingDuration)
      .setProps({ maxValue: 86400 })
      .onGet(() => (this.state.remaining_min || 0) * 60);

    // Custom read-only characteristics for the Stream Deck panel.
    this.addCustom(this.svcRunning);
  }

  drainRunning() {
    const s = this.state;
    return RUN_STATES.has(String(s.state || '').toLowerCase()) && /_Course_28$/i.test(String(s.course || ''));
  }

  onDrainSet(v) {
    const C = hap.Characteristic;
    const revert = (why) => {
      if (why) this.log.warn(`Drain/Spin not started: ${why}`);
      setTimeout(() => this.svcDrain.updateCharacteristic(C.On, this.drainRunning()), 300);
    };
    if (!v) return revert(); // the washer stops a course itself; nothing to send
    if (this.drainRunning()) return;
    if (!this.opts.allowWrites) return revert('commands are off (allowWrites)');
    if (!this.state.remote_control) return revert('Remote Control is off on the washer');
    if (RUN_STATES.has(String(this.state.state || '').toLowerCase())) return revert('a cycle is running');
    this.log.info('Drain/Spin: sending to washer');
    const id = this.send({ cmd: 'spin' });
    if (id < 0) return revert('washer connection not ready');
    this.pending.set(id, (ok, detail) => {
      if (!ok) revert(detail);
      this.send({ cmd: 'refresh' });
    });
  }

  addCustom(svc) {
    const stale = svc.characteristics.find((c) => c.UUID === 'b9a1e6c0-0007-4a10-9b00-7f3a1b2c0007');
    if (stale) svc.removeCharacteristic(stale);
    for (const key of Object.keys(this.Custom)) {
      if (!svc.testCharacteristic(this.Custom[key])) {
        svc.addCharacteristic(this.Custom[key]);
      }
    }
  }

  doneState() {
    const s = String(this.state.state || '').toLowerCase();
    // 1 = CONTACT_NOT_DETECTED ("open") = done
    return DONE_STATES.has(s) ? 1 : 0;
  }

  onRunningSet(v) {
    const running = RUN_STATES.has(String(this.state.state || '').toLowerCase());
    if (!this.opts.allowWrites) {
      // Revert the switch; we are read-only for now.
      setTimeout(() => this.svcRunning.updateCharacteristic(hap.Characteristic.On, running), 200);
      return;
    }
    this.send({ cmd: v ? 'resume' : 'pause' });
  }

  // ---- first-run setup: Python env and certificate ---------------------
  run(cmd, args, opts) {
    return new Promise((resolve, reject) => {
      execFile(cmd, args, Object.assign({ timeout: 600000, maxBuffer: 4 << 20 }, opts || {}),
        (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).toString().trim().split('\n').pop()))
          : resolve(String(stdout).trim())));
    });
  }

  /** A Python 3.11+ (smartthings-local needs it): pythonBin, else the usual places and pyenv. */
  async findPython() {
    const home = os.homedir();
    const cands = [];
    if (this.config.pythonBin) cands.push(this.config.pythonBin);
    cands.push('python3.13', 'python3.12', 'python3.11',
      '/opt/homebrew/bin/python3', '/usr/local/bin/python3.13', '/usr/local/bin/python3.12',
      '/usr/local/bin/python3.11', '/usr/local/bin/python3', '/usr/bin/python3', 'python3');
    try {
      const root = path.join(home, '.pyenv', 'versions');
      for (const v of fs.readdirSync(root).sort().reverse()) cands.push(path.join(root, v, 'bin', 'python3'));
    } catch { /* no pyenv */ }
    for (const c of cands) {
      try {
        const ok = await this.run(c, ['-c', 'import sys; print(sys.version_info >= (3, 11))'], { timeout: 10000 });
        if (ok === 'True') return c;
      } catch { /* not there */ }
    }
    throw new Error('no Python 3.11 or newer found (install one, or set "Python 3.11+ to build with")');
  }

  async ensureSetup() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const check = ['-I', '-c', 'import smartthings_local, cbor2'];

    if (!this.config.python) {
      let ready = false;
      try { await this.run(this.opts.python, check, { timeout: 30000 }); ready = true; } catch { /* build it */ }
      if (!ready) {
        const py = await this.findPython();
        const venv = path.join(this.dataDir, 'venv');
        this.log.info(`First run: building the Python environment with ${py} (a minute or two)…`);
        await this.run(py, ['-m', 'venv', venv]);
        await this.run(this.opts.python, ['-m', 'pip', 'install', '--quiet', '--upgrade', 'pip', 'smartthings-local']);
        await this.run(this.opts.python, check, { timeout: 30000 });
        this.log.info('Python environment ready.');
      }
    }

    if (!fs.existsSync(this.opts.cert) || !fs.existsSync(this.opts.key)) {
      if (this.config.cert || this.config.key) throw new Error(`certificate not found (${this.opts.cert})`);
      this.log.info(`First run: creating the self-signed client certificate in ${this.opts.certDir}`);
      await this.run('bash', [path.join(this.pyDir, 'generate_cert.sh')],
        { env: Object.assign({}, process.env, { OUT_DIR: this.opts.certDir }) });
    }
  }

  // ---- history kept by the plugin (the washer keeps none locally) -------
  loadStats() {
    try {
      const s = JSON.parse(fs.readFileSync(this.statsFile, 'utf8'));
      if (s && Array.isArray(s.cycles)) return s;
    } catch { /* first run */ }
    return { cycles: [], countedSince: Date.now(), month: null };
  }

  saveStats() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.statsFile, JSON.stringify(this.stats));
    } catch (e) {
      this.log.warn(`Could not save history: ${e.message}`);
    }
  }

  /** A cycle ending (running → End) is counted; the month's energy starts from its first reading. */
  trackStats(prev, s) {
    let dirty = false;
    const was = String(prev.state || '').toLowerCase();
    const now = String(s.state || '').toLowerCase();
    const whNow = this.energyWh(s);
    // A cycle starting: the energy counter now, for the cycle's energy at its end.
    if (!RUN_STATES.has(was) && was !== 'pause' && RUN_STATES.has(now) && whNow != null) {
      this.stats.cycleStartWh = whNow;
      dirty = true;
    }
    if ((RUN_STATES.has(was) || was === 'pause') && DONE_STATES.has(now)) {
      const used = whNow != null && this.stats.cycleStartWh != null ? whNow - this.stats.cycleStartWh : null;
      this.stats.cycles.push({ end: Date.now(), course: s.course_name || s.course || '', wh: used });
      this.stats.cycleStartWh = null;
      this.stats.cycles = this.stats.cycles.slice(-500);
      dirty = true;
    }
    const wh = this.energyWh(s);
    if (wh != null) {
      // Hourly and daily energy, as the SmartThings app charts it: each rise of the
      // washer's lifetime counter (0.1 kWh steps) goes to the hour and day it was seen in.
      const last = this.stats.lastWhSeen;
      if (last != null && wh > last && wh - last < 20000) {
        const t = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const day = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
        const hour = `${day}T${pad(t.getHours())}`;
        const hours = (this.stats.hours = this.stats.hours || {});
        const days = (this.stats.days = this.stats.days || {});
        hours[hour] = (hours[hour] || 0) + (wh - last);
        days[day] = (days[day] || 0) + (wh - last);
        for (const k of Object.keys(hours).sort().slice(0, -72)) delete hours[k];
        for (const k of Object.keys(days).sort().slice(0, -62)) delete days[k];
      }
      if (last !== wh) {
        this.stats.lastWhSeen = wh;
        dirty = true;
      }
      const d = new Date();
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const m = this.stats.month;
      if (!m || m.key !== key) {
        // A new month: from the last reading (whole month) if we were running, else from now.
        const whole = !!(m && m.lastWh != null);
        this.stats.month = { key, startWh: whole ? m.lastWh : wh, since: whole ? new Date(d.getFullYear(), d.getMonth(), 1).getTime() : Date.now(), lastWh: wh };
        dirty = true;
      } else if (m.lastWh !== wh) {
        m.lastWh = wh;
        dirty = true;
      }
      // "This month so far" from the SmartThings app (the washer keeps no monthly count):
      // the month counts on from it. Each value entered is applied once, to the month it
      // was entered in; later months count from their start as usual.
      const seed = parseFloat(this.config.energyMonthSoFar);
      if (!isNaN(seed) && seed >= 0 && this.stats.seedApplied !== seed) {
        const cur = this.stats.month;
        cur.startWh = wh - seed * 1000;
        cur.since = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
        this.stats.seedApplied = seed;
        dirty = true;
        this.log.info(`Energy this month set to ${seed} kWh so far (from settings).`);
      }
    }
    if (dirty) this.saveStats();
  }

  energyWh(s) {
    const v = parseFloat(s.energy_wh);
    if (isNaN(v)) return null;
    return String(s.energy_unit || 'Wh').toLowerCase() === 'kwh' ? v * 1000 : v;
  }

  care() {
    const s = this.state;
    const since = s.washes_since_drum_clean;
    const every = s.drum_clean_every;
    if (since == null || !every) return { due: false };
    const until = Math.max(0, every - since);
    return { washesSince: since, every, washesUntil: until, due: until <= 0, lastClean: s.last_drum_clean || null };
  }

  usage() {
    const day = 86400000;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const perDay = [0, 0, 0, 0, 0, 0, 0];
    const counts = {};
    for (const c of this.stats.cycles) {
      const i = 6 - Math.floor((today.getTime() + day - 1 - c.end) / day);
      if (i >= 0 && i <= 6) perDay[i]++;
      if (c.course && !/drain\/spin/i.test(c.course)) counts[c.course] = (counts[c.course] || 0) + 1;
    }
    const most = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    return {
      last7Days: perDay.reduce((a, b) => a + b, 0),
      perDay,
      mostUsed: most ? most[0] : null,
      counted: this.stats.cycles.length,
      countedSince: this.stats.countedSince,
    };
  }

  energy() {
    const wh = this.energyWh(this.state);
    const m = this.stats.month;
    const month = wh != null && m ? Math.max(0, (wh - m.startWh) / 1000) : null;
    const rate = parseFloat(this.config.energyRate);
    return {
      thisMonthKWh: month == null ? null : Math.round(month * 100) / 100,
      cost: month != null && rate > 0 ? Math.round(month * rate * 10) / 10 : null,
      currency: this.config.currency || '',
      monthSince: m ? m.since : null,
      lifetimeKWh: wh == null ? null : Math.round(wh / 100) / 10,
      ...this.energyHistory(),
      // Live power, when the washer measures it (this firmware sends -500: not measured).
      watts: (() => { const w = parseFloat(this.state.watts); return isNaN(w) || w < 0 ? null : w; })(),
    };
  }

  /** Today's and this hour's energy, the last 24 hours and 14 days (Wh), the last wash's. */
  energyHistory() {
    const pad = (n) => String(n).padStart(2, '0');
    const dayKey = (t) => `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
    const hours = this.stats.hours || {};
    const days = this.stats.days || {};
    const now = new Date();
    const hourly = [];
    for (let i = 23; i >= 0; i--) {
      const t = new Date(now.getTime() - i * 3600000);
      const k = `${dayKey(t)}T${pad(t.getHours())}`;
      hourly.push({ hour: k, wh: hours[k] || 0 });
    }
    const daily = [];
    for (let i = 13; i >= 0; i--) {
      const t = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      daily.push({ day: dayKey(t), wh: days[dayKey(t)] || 0 });
    }
    const lastWash = [...this.stats.cycles].reverse().find((c) => c.wh != null);
    const kwh = (wh) => Math.round(wh / 100) / 10;
    return {
      todayKWh: kwh(days[dayKey(now)] || 0),
      thisHourKWh: kwh(hourly[23].wh),
      lastWashKWh: lastWash ? kwh(lastWash.wh) : null,
      lastWashCourse: lastWash ? lastWash.course : null,
      hourly,
      daily,
    };
  }

  // ---- read-only status (for dashboards; HomeKit hides custom values) ----
  statusJson() {
    const s = this.state;
    const st = String(s.state || '').toLowerCase();
    return {
      name: this.name,
      connected: !!this.connected,
      updated: this.stateAt || 0,
      state: s.state || null,
      running: RUN_STATES.has(st),
      done: DONE_STATES.has(st),
      stage: s.progress && s.progress !== 'None' ? s.progress : null,
      stages: Array.isArray(s.supported_progress) ? s.supported_progress.filter((p) => p !== 'None') : [],
      progressPct: s.progress_pct == null ? null : clampInt(s.progress_pct, 0, 100),
      remainingMin: s.remaining_min == null ? null : s.remaining_min,
      course: s.course_name || s.course || null,
      courseCode: s.course || null,
      power: s.power || null,
      remoteControl: !!s.remote_control,
      spinLevel: s.spin_level || null,
      waterTemp: s.water_temp || null,
      rinseCycles: s.rinse_cycles || null,
      drainRunning: this.drainRunning(),
      allowWrites: this.opts.allowWrites,
      care: this.care(),
      energy: this.energy(),
      // The washer's lifetime water counter, read as millilitres (about 39 L a wash here).
      waterLitres: s.water_total == null ? null : Math.round(s.water_total / 1000),
      usage: this.usage(),
      services: { drain: `${this.name} Drain/Spin`, running: `${this.name} Running`, done: `${this.name} Done` },
    };
  }

  startStatusServer() {
    const port = this.config.statusPort === 0 ? 0 : (parseInt(this.config.statusPort, 10) || 8582);
    if (!port) return;
    this.server = http.createServer((req, res) => {
      const route = String(req.url || '').split('?')[0].replace(/\/+$/, '');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET' });
        return res.end();
      }
      if (req.method !== 'GET' || (route !== '' && route !== '/status')) {
        res.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(JSON.stringify(this.statusJson()));
    });
    this.server.on('error', (e) => this.log.warn(`Status server on port ${port}: ${e.message}`));
    this.server.listen(port, this.config.statusBind || '0.0.0.0',
      () => this.log.info(`Read-only status at http://<this host>:${port}/status`));
  }

  // ---- sidecar ---------------------------------------------------------
  startSidecar() {
    const args = [
      '-I', path.join(this.pyDir, 'washer_bridge.py'),
      '--host', this.opts.host,
      '--cert', this.opts.cert,
      '--key', this.opts.key,
      '--idle-interval', String(this.config.idleInterval || 30),
      '--run-interval', String(this.config.runInterval || 5),
    ];
    if (this.opts.port) args.push('--port', String(this.opts.port));
    if (this.opts.allowWrites) args.push('--allow-writes');
    const names = {};
    for (const e of Array.isArray(this.config.courseNames) ? this.config.courseNames : []) {
      if (e && e.code && e.name) names[String(e.code).trim()] = String(e.name);
    }
    if (Object.keys(names).length) args.push('--course-names', JSON.stringify(names));

    this.log.info(`Starting washer sidecar: ${this.opts.python} ${args.join(' ')}`);
    const child = spawn(this.opts.python, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;

    readline.createInterface({ input: child.stdout }).on('line', (line) => this.onLine(line));
    readline.createInterface({ input: child.stderr }).on('line', (l) => this.log.debug(`[py] ${l}`));
    child.on('exit', (code) => {
      this.log.warn(`Sidecar exited (${code}); restarting in 5s`);
      this.child = null;
      if (!this.stopping) setTimeout(() => this.startSidecar(), 5000);
    });
  }

  stopSidecar() {
    this.stopping = true;
    if (this.child) this.child.kill();
  }

  send(cmd) {
    if (!this.child) return -1;
    const id = ++this.cmdId;
    cmd.id = id;
    this.child.stdin.write(JSON.stringify(cmd) + '\n');
    return id;
  }

  onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    switch (msg.t) {
      case 'state': return this.onState(msg);
      case 'status':
        this.connected = !!msg.connected;
        this.log.info(`Washer ${msg.connected ? 'connected' : 'disconnected'}: ${msg.detail}`);
        return;
      case 'ack': {
        this.log.info(`Command ${msg.id}: ${msg.ok ? 'ok' : 'failed'} (${msg.detail})`);
        const cb = this.pending.get(msg.id);
        if (cb) { this.pending.delete(msg.id); cb(msg.ok, msg.detail); }
        return;
      }
      case 'log':
        this.log[msg.level === 'warn' ? 'warn' : 'info'](`[py] ${msg.msg}`);
        return;
    }
  }

  onState(s) {
    // This washer parks on the Finish stage with state still "Run" (and 1 min left) once a
    // cycle is done, rather than reporting "End": count that as done.
    if (String(s.progress || '').toLowerCase() === 'finish' && RUN_STATES.has(String(s.state || '').toLowerCase())) {
      s = Object.assign({}, s, { state_raw: s.state, state: 'End', remaining_min: 0 });
    }
    const prev = this.state;
    this.state = s;
    this.stateAt = Date.now();
    this.trackStats(prev, s);
    this.svcDrum.updateCharacteristic(hap.Characteristic.ContactSensorState, this.care().due ? 1 : 0);
    const C = hap.Characteristic;
    const sLower = String(s.state || '').toLowerCase();
    const running = RUN_STATES.has(sLower);

    this.svcRunning.updateCharacteristic(C.On, running);
    this.svcDone.updateCharacteristic(C.ContactSensorState, this.doneState());
    this.svcRC.updateCharacteristic(C.OccupancyDetected, s.remote_control ? 1 : 0);
    this.svcTime.updateCharacteristic(C.Active, running ? 1 : 0);
    this.svcTime.updateCharacteristic(C.InUse, running ? 1 : 0);
    this.svcTime.updateCharacteristic(C.RemainingDuration, (s.remaining_min || 0) * 60);

    // custom
    this.svcRunning.updateCharacteristic(this.Custom.CycleState, s.state || 'unknown');
    this.svcRunning.updateCharacteristic(this.Custom.CycleName, s.course_name || s.course || '');
    this.svcRunning.updateCharacteristic(this.Custom.Progress, s.progress || '');
    this.svcRunning.updateCharacteristic(this.Custom.ProgressPct, clampInt(s.progress_pct, 0, 100));
    this.svcRunning.updateCharacteristic(this.Custom.SpinLevel, String(s.spin_level || ''));
    this.svcRunning.updateCharacteristic(this.Custom.RemainingMin, clampInt(s.remaining_min, 0, 1440));
    this.svcDrain.updateCharacteristic(C.On, this.drainRunning());
  }
}

function clampInt(v, lo, hi) {
  const n = parseInt(v, 10);
  if (isNaN(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}
