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

- **Running** (switch) — on while a cycle runs. Off = pause (only when `allowWrites`).
- **Done** (contact sensor) — "open" when a cycle finishes; enable notifications on it.
- **Remote Control** (occupancy sensor) — on when the washer will accept commands.
- **Auto Drain/Spin** (switch) — arm the post-cycle auto spin (local toggle).
- **Time Remaining** (valve) — remaining duration while running.

The Running service also carries custom read-only characteristics (cycle state,
course, progress %, spin level, remaining minutes) for the Stream Deck panel.

## Status / limitations

- **Read path: working** and tested in isolation.
- **No door sensor.** This firmware exposes no door/lock resource, so the auto
  drain/spin uses a plain timer (`autoSpinMinutes`, default 10) after the cycle
  ends — it fires if the washer is still powered on and no new cycle started.
- **Commands are gated.** `allowWrites` defaults to **false**. The washer only
  accepts commands while **Remote Control / Smart Control** is enabled at the
  panel (door closed), and it may switch itself off after a cycle ends or a
  power cut. The exact write surface for "drain/spin" on this unit is still to
  be confirmed. Keep writes off until verified on your machine.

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
