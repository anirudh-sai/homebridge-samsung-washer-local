#!/usr/bin/env python3
"""
washer_bridge.py -- sidecar between a Samsung washer (local DTLS-CoAP) and the
Homebridge plugin. Reads the washer's resources on a poll loop, reconnects on
drop, and prints one JSON state object per line to stdout whenever state
changes (plus a heartbeat). Reads one JSON command per line on stdin.

Protocol (stdout), one compact JSON object per line:
  {"t":"state", ...fields...}      current washer state
  {"t":"status","connected":bool,"detail":str}
  {"t":"ack","id":..,"ok":bool,"detail":str}   reply to a command
  {"t":"log","level":"info","msg":str}

Commands (stdin), one JSON object per line:
  {"id":1,"cmd":"refresh"}                    force an immediate poll+emit
  {"id":2,"cmd":"spin"}                       start a drain/spin course
  {"id":3,"cmd":"pause"} / {"cmd":"resume"}

Writes are GATED: they are only attempted when the washer currently reports
remoteControlEnabled == true. Otherwise the command is acked ok:false with
detail "remote_control_off". Nothing here is sent until a command arrives, so
plain monitoring never writes to the appliance.
"""
from __future__ import annotations

import argparse
import json
import os
import selectors
import sys
import threading
import time

import cbor2
from smartthings_local.protocol.dtls_session import DtlsCoapSession
from smartthings_local.protocol.ocf_discovery import discover_ocf_secure_ports

# Resource hrefs validated against the WW70T502DAX1TL on 2026-12-16. The
# functional tree is not discoverable via /oic/res; we read by known href.
R_STATE = ["operational", "state", "vs", "0"]
R_WASHER = ["washer", "vs", "0"]
R_RC = ["remotectrl", "vs", "0"]
R_POWER = ["power", "vs", "0"]
R_COURSE = ["st", "washercourse", "vs", "0"]
R_ENERGY = ["energy", "consumption", "vs", "0"]
R_KIDS = ["kidslock", "vs", "0"]
R_ALARMS = ["alarms", "vs", "0"]
R_WATER = ["water", "consumption", "vs", "0"]
# Large (supportedOptions); holds the drum-clean counter, read every few minutes.
R_OPTIONS = ["course", "vs", "0"]
EXTRAS_MAX_AGE = 300.0

# Course names for Table_02 washers, from LocalThings' washer_cycle_table_02
# (mbillow/localthings, MIT). 0x34 confirmed on a WW70T502 as Daily Wash.
# A code not listed is shown as "Course <code>".
COURSE_NAMES = {
    "Table_02": {
        0x1B: "Cotton", 0x1C: "Eco 40-60", 0x1D: "Super Speed",
        0x1E: "15' Quick Wash", 0x20: "Hygiene Steam", 0x21: "Colors",
        0x22: "Wool", 0x23: "Outdoor", 0x24: "Bedding", 0x25: "Synthetics",
        0x26: "Delicates", 0x27: "Rinse+Spin", 0x28: "Drain/Spin",
        0x29: "Drum Clean+", 0x2D: "Silent Wash", 0x2E: "Baby Care",
        0x2F: "Activewear", 0x30: "Cloudy Day", 0x32: "Shirts",
        0x33: "Towels", 0x34: "Daily Wash", 0x66: "Denim",
        0x8F: "Intense Cold", 0x96: "Less Microfiber",
    },
}
DRAIN_SPIN_CODE = 0x28


def course_name(mode, overrides=None):
    """'Table_02_Course_34' -> 'Daily Wash'. Overrides (by full mode string
    or by hex code like '34') win over the built-in table."""
    if not isinstance(mode, str) or "_Course_" not in mode:
        return mode or ""
    table, _, code_str = mode.partition("_Course_")
    overrides = overrides or {}
    for k in (mode, code_str, code_str.upper(), code_str.lower()):
        if k in overrides:
            return overrides[k]
    try:
        code = int(code_str, 16)
    except ValueError:
        return mode
    return COURSE_NAMES.get(table, {}).get(code, f"Course {code_str}")


def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def log(msg, level="info"):
    emit({"t": "log", "level": level, "msg": msg})


def _g(d, key, default=None):
    if not isinstance(d, dict):
        return default
    return d.get(key, default)


def hhmmss_to_min(s):
    """'00:14:00' -> 14 (rounded). Returns None if unparseable."""
    try:
        parts = [int(x) for x in str(s).split(":")]
        while len(parts) < 3:
            parts.insert(0, 0)
        h, m, sec = parts[-3], parts[-2], parts[-1]
        return h * 60 + m + (1 if sec >= 30 else 0)
    except Exception:
        return None


class Washer:
    def __init__(self, host, cert, key, port=None, course_overrides=None):
        self.course_overrides = course_overrides or {}
        self.host = host
        self.cert = cert
        self.key = key
        self.port = port
        self.sess = None
        self.lock = threading.Lock()
        self.extras = {}
        self.extras_at = 0.0
        self.extras_state = None

    def read_extras(self, state):
        """Drum-clean counter and lifetime water: re-read every few minutes, and when
        the cycle state changes (a cycle ending moves the counter)."""
        now = time.time()
        if self.extras and now - self.extras_at < EXTRAS_MAX_AGE and state == self.extras_state:
            return self.extras
        opts = {}
        for o in (self.get(R_OPTIONS)[1] or {}).get("x.com.samsung.da.options", []) or []:
            if isinstance(o, str):
                k, _, v = o.partition("_")
                opts[k] = v

        def num(v):
            try:
                return int(v)
            except (TypeError, ValueError):
                return None

        water = (self.get(R_WATER)[1] or {}).get("x.com.samsung.da.cumulativeWater")
        log_ = [d for d in (opts.get("DrumCleanLog") or "").split("|") if d]
        self.extras = {
            "washes_since_drum_clean": num(opts.get("WashingTimes")),
            "drum_clean_every": num(opts.get("DrumCleanProposal")),
            "last_drum_clean": log_[-1] if log_ else None,
            "water_total": num(water),
        }
        self.extras_at = now
        self.extras_state = state
        return self.extras

    def _discover_port(self):
        if self.port:
            return self.port
        res = discover_ocf_secure_ports(self.host)
        if getattr(res, "ports", None):
            return res.ports[0]
        return 49155  # last-known fallback for this unit

    def connect(self):
        port = self._discover_port()
        sess = DtlsCoapSession(self.host, port, cert_path=self.cert, key_path=self.key)
        sess.connect()
        sess.start_reader()
        self.sess = sess
        self.port = port
        emit({"t": "status", "connected": True, "detail": f"{self.host}:{port}"})

    def close(self):
        try:
            if self.sess:
                self.sess.close()
        except Exception:
            pass
        self.sess = None

    def get(self, segs):
        with self.lock:
            code, body = self.sess.get(segs)
        if code != 69:  # 2.05 Content
            return code, None
        if not body:
            return code, {}
        return code, cbor2.loads(body)

    def post(self, segs, payload):
        with self.lock:
            code, body = self.sess.post(segs, cbor2.dumps(payload))
        return code, body

    def read_all(self):
        st = self.get(R_STATE)[1] or {}
        wash = self.get(R_WASHER)[1] or {}
        rc = self.get(R_RC)[1] or {}
        power = self.get(R_POWER)[1] or {}
        course = self.get(R_COURSE)[1] or {}
        energy = self.get(R_ENERGY)[1] or {}
        kids = self.get(R_KIDS)[1] or {}

        remaining_raw = _g(st, "x.com.samsung.da.remainingTime", "00:00:00")
        rc_raw = str(_g(rc, "x.com.samsung.da.remoteControlEnabled", "false")).lower()
        return {
            "t": "state",
            "state": _g(st, "x.com.samsung.da.state"),            # Ready/Run/Pause/End...
            "progress": _g(st, "x.com.samsung.da.progress"),       # None/Spin/Finish/...
            "progress_pct": _g(st, "x.com.samsung.da.progressPercentage"),
            "remaining_min": hhmmss_to_min(remaining_raw),
            "remaining_raw": remaining_raw,
            "delay_end": _g(st, "x.com.samsung.da.delayEndTime"),
            "supported_progress": _g(st, "x.com.samsung.da.supportedProgress"),
            "power": _g(power, "x.com.samsung.da.power"),          # On/Off
            "remote_control": rc_raw == "true",
            "course": _g(course, "x.com.samsung.da.st.washerMode"),
            "course_table": _g(course, "x.com.samsung.da.st.courseTable"),
            "course_name": course_name(_g(course, "x.com.samsung.da.st.washerMode"),
                                       self.course_overrides),
            "spin_level": _g(wash, "x.com.samsung.da.spinLevel"),
            "supported_spin": _g(wash, "x.com.samsung.da.supportedSpinLevel"),
            "water_temp": _g(wash, "x.com.samsung.da.waterTemperature"),
            "rinse_cycles": _g(wash, "x.com.samsung.da.rinseCycles"),
            "kids_lock": _g(kids, "x.com.samsung.da.kidsLock"),
            "energy_wh": _g(energy, "x.com.samsung.da.cumulativePower"),
            "energy_unit": _g(energy, "x.com.samsung.da.cumulativeUnit"),
            # Negative (e.g. -500) means the washer doesn't measure it.
            "watts": _g(energy, "x.com.samsung.da.instantaneousPower"),
            **self.read_extras(_g(st, "x.com.samsung.da.state")),
            "ts": int(time.time()),
        }


def running_state(s):
    return str(s or "").lower() in ("run", "running", "active")


def _changed(code):
    # CoAP 2.01 Created .. 2.05 Content (65..69) all mean the write landed.
    return code in (65, 66, 67, 68, 69)


def handle_command(w, cmd, last_state):
    """Attempt a write. GATED on remote_control. Returns (ok, detail)."""
    name = cmd.get("cmd")
    if name == "refresh":
        return True, "refresh"
    if not last_state or not last_state.get("remote_control"):
        return False, "remote_control_off"

    if name in ("pause", "resume"):
        want = {"pause": "Pause", "resume": "Run"}[name]
        code, _ = w.post(R_STATE, {"x.com.samsung.da.state": want})
        return _changed(code), f"state->{want} code={code}"

    if name == "spin":
        # Select the Drain/Spin course, start it, then read back to confirm.
        if running_state(last_state.get("state")):
            return False, "cycle_running"
        table = last_state.get("course_table") or "Table_02"
        if table not in COURSE_NAMES:
            return False, f"unknown_course_table:{table}"
        mode = f"{table}_Course_{DRAIN_SPIN_CODE:02X}"
        code1, _ = w.post(R_COURSE, {"x.com.samsung.da.st.washerMode": mode})
        if not _changed(code1):
            return False, f"course_select_refused code={code1}"
        time.sleep(1.5)
        code2, _ = w.post(R_STATE, {"x.com.samsung.da.state": "Run"})
        if not _changed(code2):
            return False, f"start_refused code={code2}"
        time.sleep(4)
        now = w.read_all()
        if now.get("course") == mode and running_state(now.get("state")):
            return True, "drain_spin_started"
        return False, f"not_confirmed course={now.get('course')} state={now.get('state')}"
    return False, f"unknown_cmd:{name}"


def stdin_thread(cmd_queue):
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            cmd_queue.append(json.loads(line))
        except Exception as e:
            log(f"bad command json: {e}", "warn")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", required=True)
    ap.add_argument("--cert", required=True)
    ap.add_argument("--key", required=True)
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--idle-interval", type=float, default=30.0)
    ap.add_argument("--run-interval", type=float, default=5.0)
    ap.add_argument("--allow-writes", action="store_true")
    ap.add_argument("--course-names", default="{}",
                    help="JSON map of course code (e.g. '34') or mode to name")
    args = ap.parse_args()

    try:
        overrides = json.loads(args.course_names) or {}
    except Exception:
        overrides = {}
    w = Washer(args.host, args.cert, args.key, port=args.port or None,
               course_overrides=overrides)
    cmd_queue = []
    threading.Thread(target=stdin_thread, args=(cmd_queue,), daemon=True).start()

    last_emit = None
    last_state = None
    backoff = 2.0

    while True:
        try:
            if w.sess is None:
                w.connect()
                backoff = 2.0
            # drain commands first (refresh forces an emit this tick)
            force = False
            while cmd_queue:
                cmd = cmd_queue.pop(0)
                if cmd.get("cmd") == "refresh":
                    force = True
                    continue
                if not args.allow_writes:
                    emit({"t": "ack", "id": cmd.get("id"), "ok": False,
                          "detail": "writes_disabled"})
                    continue
                ok, detail = handle_command(w, cmd, last_state)
                emit({"t": "ack", "id": cmd.get("id"), "ok": ok, "detail": detail})

            state = w.read_all()
            last_state = state
            payload = json.dumps({k: v for k, v in state.items() if k != "ts"},
                                 separators=(",", ":"))
            if force or payload != last_emit:
                emit(state)
                last_emit = payload

            interval = args.run_interval if running_state(state.get("state")) else args.idle_interval
            # wake early if a command arrives
            waited = 0.0
            while waited < interval and not cmd_queue:
                time.sleep(0.25)
                waited += 0.25
        except Exception as e:
            emit({"t": "status", "connected": False, "detail": str(e)})
            w.close()
            time.sleep(backoff)
            backoff = min(backoff * 1.5, 30.0)


if __name__ == "__main__":
    main()
