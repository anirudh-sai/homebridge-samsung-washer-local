'use strict';

const path = require('path');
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
      unit: hap.Units.SECONDS, minValue: 0, maxValue: 1440, minStep: 1,
    }),
    AutoSpinArmed: make('Auto Spin Armed', 'b9a1e6c0-0007-4a10-9b00-7f3a1b2c0007', F.STRING),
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
      autoSpinMinutes: this.config.autoSpinMinutes || 10,
    };

    this.Custom = defineCustom(hap.Characteristic);
    this.accessories = [];
    this.state = {};           // latest sidecar state
    this.autoSpinEnabled = false; // the "Auto Drain/Spin" switch
    this.autoSpinTimer = null;
    this.cmdId = 0;
    this.pending = new Map();

    if (!this.opts.host) {
      this.log.error('No "host" set for the washer; plugin idle.');
      return;
    }

    this.api.on('didFinishLaunching', () => {
      this.setupAccessory();
      this.startSidecar();
    });
    this.api.on('shutdown', () => this.stopSidecar());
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

    // Auto Drain/Spin arm switch (local state; no washer command to toggle)
    this.svcAutoSpin = svc(Service.Switch, 'autospin', `${this.name} Auto Drain/Spin`);
    this.svcAutoSpin.getCharacteristic(Characteristic.On)
      .onGet(() => this.autoSpinEnabled)
      .onSet((v) => { this.autoSpinEnabled = !!v; this.log.info(`Auto Drain/Spin ${v ? 'armed' : 'off'}`); });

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

  addCustom(svc) {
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
        this.log.info(`Washer ${msg.connected ? 'connected' : 'disconnected'}: ${msg.detail}`);
        return;
      case 'ack':
        this.log.info(`Command ${msg.id}: ${msg.ok ? 'ok' : 'failed'} (${msg.detail})`);
        return;
      case 'log':
        this.log[msg.level === 'warn' ? 'warn' : 'info'](`[py] ${msg.msg}`);
        return;
    }
  }

  onState(s) {
    const prev = this.state;
    this.state = s;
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
    this.svcRunning.updateCharacteristic(this.Custom.CycleName, s.course || '');
    this.svcRunning.updateCharacteristic(this.Custom.Progress, s.progress || '');
    this.svcRunning.updateCharacteristic(this.Custom.ProgressPct, clampInt(s.progress_pct, 0, 100));
    this.svcRunning.updateCharacteristic(this.Custom.SpinLevel, String(s.spin_level || ''));
    this.svcRunning.updateCharacteristic(this.Custom.RemainingMin, clampInt(s.remaining_min, 0, 1440));
    this.svcRunning.updateCharacteristic(this.Custom.AutoSpinArmed,
      this.autoSpinTimer ? 'counting' : (this.autoSpinEnabled ? 'armed' : 'off'));

    this.handleAutoSpin(prev, s);
  }

  // ---- auto drain/spin -------------------------------------------------
  handleAutoSpin(prev, s) {
    const was = String(prev.state || '').toLowerCase();
    const now = String(s.state || '').toLowerCase();
    const justFinished = !DONE_STATES.has(was) && DONE_STATES.has(now);
    const leftDone = DONE_STATES.has(was) && !DONE_STATES.has(now);

    if (justFinished && this.autoSpinEnabled && !this.autoSpinTimer) {
      const mins = this.opts.autoSpinMinutes;
      this.log.info(`Cycle finished; auto drain/spin in ${mins} min (if still powered on).`);
      this.autoSpinTimer = setTimeout(() => this.fireAutoSpin(), mins * 60 * 1000);
    }
    if (leftDone && this.autoSpinTimer) {
      this.log.info('Washer left the finished state; cancelling auto drain/spin.');
      clearTimeout(this.autoSpinTimer);
      this.autoSpinTimer = null;
    }
  }

  fireAutoSpin() {
    this.autoSpinTimer = null;
    const s = this.state;
    if (String(s.power || '').toLowerCase() === 'off') {
      this.log.warn('Auto drain/spin skipped: washer is powered off.');
      return;
    }
    if (!DONE_STATES.has(String(s.state || '').toLowerCase())) {
      this.log.info('Auto drain/spin skipped: washer no longer in finished state.');
      return;
    }
    if (!this.opts.allowWrites) {
      this.log.warn('Auto drain/spin due, but writes are disabled (read-only build).');
      return;
    }
    this.log.info('Auto drain/spin: sending spin command.');
    this.send({ cmd: 'spin' });
  }
}

function clampInt(v, lo, hi) {
  const n = parseInt(v, 10);
  if (isNaN(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}
