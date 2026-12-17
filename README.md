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
- **Drum Clean Due** (contact sensor) — "open" once the washer asks for a drum
  clean (its own wash counter), so Home can notify.

The Running service also carries custom read-only characteristics (state,
course name, progress stage and %, spin level, remaining minutes) for
dashboards such as a Stream Deck panel.

HomeKit (and Homebridge UI's API) can't carry the stage, course or progress,
so the plugin also serves them as read-only JSON at
`http://<homebridge host>:8582/status` (`statusPort`, 0 turns it off). It
accepts no commands: Drain/Spin goes through the HomeKit switch.

The status also carries what the SmartThings app shows under Service, as far
as the washer keeps it locally: washes until the next drum clean and the last
one, lifetime energy and this month's (counted from install; cost with
**Electricity rate**), lifetime water, and cycles per day for the last 7 days
with the most used course (the washer keeps no history locally, so these are
counted by the plugin from install).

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

It isn't on npm, so Homebridge UI's plugin search won't find it. Install it
from GitHub in a terminal on the Homebridge machine (Homebridge UI → ⋮ →
Terminal works too):

```sh
npm install -g github:anirudh-sai/homebridge-samsung-washer-local
```

(Add `sudo` if your global npm folder needs it.) Then restart Homebridge: the
plugin appears under Plugins with its settings. Set the washer's IP address,
preferably in its own child bridge.

On first start the plugin sets itself up in the Homebridge folder
(`samsung-washer-local/`), so it survives updates:

- a Python environment with `smartthings-local`, built with the newest Python
  3.11+ it finds (PATH, Homebrew, pyenv; or set **Python 3.11+ to build with**);
- the self-signed client certificate (no network, no Samsung account).

To update, run the same `npm install -g` command and restart Homebridge.

Find the washer's IP in your router's client list (often "Samsung" or
`DA_WM…`); a DHCP reservation keeps it from changing.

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
