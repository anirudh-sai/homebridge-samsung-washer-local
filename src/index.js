'use strict';

const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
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

    const dir = this.config.certDir || path.join(__dirname, '..', 'python', 'certs');
    this.pyDir = path.join(__dirname, '..', 'python');
    this.opts = {
      host: this.config.host,
      cert: this.config.cert || path.join(dir, 'client_fullchain.pem'),
      key: this.config.key || path.join(dir, 'client.key'),
      port: this.config.port || 0,
      python: this.config.python || path.join(this.pyDir, 'venv', 'bin', 'python'),
      allowWrites: !!this.config.allowWrites,
    };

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
      this.startSidecar();
      this.startStatusServer();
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
    this.state = s;
    this.stateAt = Date.now();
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
