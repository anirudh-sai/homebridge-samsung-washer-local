# homebridge-samsung-washer-local

Local (no-cloud) Homebridge plugin for a Samsung washer, over authenticated
DTLS-CoAP. A small Python sidecar (`python/washer_bridge.py`, using the
[`smartthings-local`](https://pypi.org/project/smartthings-local/) library)
holds the DTLS session and reads/writes the washer's OCF resources; the Node
plugin maps them to HomeKit.

Built and validated against **WW70T502DAX1TL** (controller WS.5.1.32). Other
Samsung washers on the same local OCF interface are likely to work; the
resource hrefs are read by known path (see `python/washer_bridge.py`).

## What it exposes in Home

- **Running** (switch) — on while a cycle runs. Off = pause (only with `allowWrites`).
- **Done** (contact sensor) — "open" when a cycle finishes; turn on notifications for it.
- **Remote Control** (occupancy sensor) — on while the washer accepts commands.
- **Drain/Spin** (switch) — turning it on starts the Drain/Spin course; it reads
  on while that course runs. Sent only with `allowWrites`, Remote Control on,
  and no cycle running. The plugin runs no timers of its own — if you want a
  drain after a cycle, build it as a HomeKit automation (e.g. when Done opens,
  wait, then turn on Drain/Spin).
- **Time Remaining** (valve) — remaining duration while running.

The Running service also carries custom read-only characteristics (state,
course name, progress stage and %, spin level, remaining minutes) for
dashboards such as a Stream Deck panel.

HomeKit (and Homebridge UI's API) can't carry the stage, course or progress,
so the plugin also serves them as read-only JSON at
`http://<homebridge host>:8582/status` (`statusPort`, 0 turns it off). It
accepts no commands: Drain/Spin goes through the HomeKit switch.

Course codes are shown by name (Table_02: Cotton, Eco 40-60, Daily Wash,
Drain/Spin, …). Add names for any others under **Course names**.

## Status / limitations

- **Readings: working** on a WW70T502 (state, stage, time left, course,
  temperature, spin, Remote Control).
- **No door sensor.** This firmware reports no door/lock state.
- **Commands are off by default** (`allowWrites: false`). The washer accepts
  them only while Remote Control / Smart Control is on. Drain/Spin selects
  course `_Course_28` then starts it, and only reports success once the washer
  reads back as running that course; it has not yet been confirmed on every
  unit, so test it once with the door closed before relying on it.

## Install

1. Clone into your Homebridge machine's custom-plugin folder and `cd` in.
2. Python deps: `python3 -m venv python/venv && python/venv/bin/pip install smartthings-local`
3. Certificate (once, self-signed, no network, no Samsung account):
   `./python/generate_cert.sh` — writes `python/certs/client_fullchain.pem` +
   `client.key`. These are **not** committed; generate your own.
4. Find your washer's IP (your router's client list; often "Samsung" / `DA_WM…`).
5. Add the `SamsungWasherLocal` platform to your Homebridge config — **in its
   own child bridge**, so it can't affect the rest of the bridge.

## Setup (child bridge) example

```json
{
  "platform": "SamsungWasherLocal",
  "name": "Washer",
  "host": "192.0.2.10",
  "allowWrites": false,
  "_bridge": { "username": "0E:2A:4C:3F:81:77", "port": 51888 }
}
```
