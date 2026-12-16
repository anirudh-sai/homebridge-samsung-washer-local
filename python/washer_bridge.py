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
  {"id":3,"cmd":"pause"} / {"cmd":"resume"} / {"cmd":"stop"}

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
    def __init__(self, host, cert, key, port=None):
        self.host = host
        self.cert = cert
        self.key = key
        self.port = port
        self.sess = None
        self.lock = threading.Lock()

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
            "spin_level": _g(wash, "x.com.samsung.da.spinLevel"),
            "supported_spin": _g(wash, "x.com.samsung.da.supportedSpinLevel"),
            "water_temp": _g(wash, "x.com.samsung.da.waterTemperature"),
            "rinse_cycles": _g(wash, "x.com.samsung.da.rinseCycles"),
            "kids_lock": _g(kids, "x.com.samsung.da.kidsLock"),
            "energy_wh": _g(energy, "x.com.samsung.da.cumulativePower"),
            "watts": _g(energy, "x.com.samsung.da.instantaneousPower"),
            "ts": int(time.time()),
        }


def running_state(s):
    return str(s or "").lower() in ("run", "running", "active")


def handle_command(w, cmd, last_state):
    """Attempt a write. GATED on remote_control. Returns (ok, detail)."""
    name = cmd.get("cmd")
    if name == "refresh":
        return True, "refresh"
    if not last_state or not last_state.get("remote_control"):
        return False, "remote_control_off"

    # NOTE: write surfaces below mirror smartthings-local's samples but have
    # NOT yet been confirmed against this unit. Guarded by remote_control and
    # by an explicit --allow-writes flag on the process.
    if name in ("pause", "resume", "stop"):
        want = {"pause": "Pause", "resume": "Run", "stop": "Stop"}[name]
        code, _ = w.post(R_STATE, {"x.com.samsung.da.state": want})
        return (200 <= 0) or str(code).startswith("6") or code in (68, 69, 196), f"state->{want} code={code}"
    if name == "spin":
        # Placeholder: set a spin/drain course then start. Exact course code
        # for this unit to be confirmed during the remote-control test.
        return False, "spin_not_yet_calibrated"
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
    args = ap.parse_args()

    w = Washer(args.host, args.cert, args.key, port=args.port or None)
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
            payload = json.dumps(state, separators=(",", ":"))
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
