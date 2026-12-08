<picture>
<source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png">
<img src="docs/assets/logo-light.png" alt="mockingbird" width="200">
</picture>

# Mockingbird

Mockingbird is a room-scale BLE tracker. Eight ESP32 boards ("leaves")
scan BLE advertisements continuously and stream every observation to a
Raspberry Pi. The Pi estimates a 3D position for each nearby phone,
watch or tag from the per-leaf RSSI values (maximum-likelihood
multilateration followed by a Kalman filter) and serves a three.js
dashboard that shows the leaves, the tracked devices and their
uncertainty.

## System layout

```
   ESP32 leaves (x8)                 Raspberry Pi Zero W
   NimBLE scan, all adverts   ──►    collector  :9001  (TCP, NDJSON -> SQLite)
   one JSON line per obs      TCP    dashboard  :8080  (HTTP + three.js)
   HTTP :80, ArduinoOTA :3232        calibration + tracking modules
             │                                │
             └──────── mesh WiFi AP (2.4 GHz, travel router, NAT) ────┘
```

- **Leaves.** ESP32-WROOM-32 boards running PlatformIO/Arduino firmware
  with NimBLE. Each leaf joins the mesh SSID, scans continuously and
  writes each advertisement as one line of JSON to a TCP connection to
  the Pi. The collector address is found by mDNS (`mockingbird-pi.local`)
  with a build-time static fallback; a cached address is dropped on
  connect failure, so the fleet recovers on its own if the Pi gets a new
  DHCP lease. Observations go through a bounded queue on the leaf, and
  the uplink reports sent and dropped counts in its heartbeat. Each leaf
  also advertises its own BLE beacon so leaf-to-leaf RSSI can be used
  for calibration.
- **Collector** (`services/mockingbird-collector.py`). asyncio TCP
  server that timestamps every record with the Pi's clock on receipt
  and batches inserts into SQLite (WAL) once per flush interval. Per-row
  commits could not keep up on the Pi Zero W above about 100 obs/s.
- **Calibration and multilateration** (`services/mockingbird_calibration.py`).
  Fits the log-distance path-loss model RSSI(d) = P0 - 10 n log10(d)
  with per-leaf TX/RX bias terms, then estimates position by
  maximum likelihood in the dB domain: an algebraic (Bancroft-style)
  warm start, then Gauss-Newton iterations with IRLS Huber weights for
  outlier rejection. The 3x3 solves use Tikhonov regularization. Pure
  Python, no numpy, so it runs on the Pi Zero W.
- **Tracking** (`services/mockingbird_tracks.py`). Apple devices rotate
  their advertised MAC about every 15 minutes. Tracks match new MACs to
  existing tracks by RMS distance between RSSI fingerprints over the
  leaves both see, so a track survives address rotation. Each track
  runs a constant-velocity Kalman filter (Joseph-form covariance
  update) with a zero-velocity update and a velocity clamp to stop
  stationary devices from drifting. Tracks with matching fingerprints
  are grouped into entities (for example a phone and a watch worn by
  the same person).
- **Dashboard** (`services/mockingbird-dashboard.py`, `services/dashboard.html`).
  Stdlib HTTP server and a single-file three.js page: room box, leaf
  positions, track spheres with covariance ellipsoids, trails, a
  likelihood heatmap for a selected device, and a setup tab for
  entering leaf coordinates.

## Results

8 leaves streamed about 110 observations/s in aggregate into SQLite on
a Pi Zero W, with no dropped observations under continuous scanning.

## Repository layout

```
firmware/esp32-wroom-mockingbird/  leaf firmware (PlatformIO, Arduino, NimBLE, OTA)
services/
  mockingbird-collector.py         TCP collector, SQLite writer
  mockingbird_calibration.py       path-loss fit, MLE multilateration
  mockingbird_tracks.py            MAC-rotation tracking, Kalman filter, entities
  mockingbird-dashboard.py         dashboard backend (:8080)
  dashboard.html                   three.js frontend
  *.service, journald-*.conf       systemd units and journald cap
  pi/                              Pi Zero W wlan0 power-save fix and watchdog
scripts/
  bootstrap-pi-subnet-router.sh    Pi setup: mesh WiFi, forwarding, optional Tailscale route
  deploy-collector.sh              install the collector service on the Pi
  deploy-pi-wlan-fix.sh            install the wlan0 fix on the Pi
  gen-esp32-secrets.sh             write firmware/src/secrets.h from a creds file
  flash-leaf-queue.sh              OTA-flash one leaf and confirm its version
  analyze_ble_db.py                summary report over a time window of the DB
  eda/                             data-analysis scripts over the collector DB
demo/                              in-browser demo: simulated room + JS ports of the estimator
tests/                             pytest: wire format, path loss, MLE, Kalman, EDA scripts
```

## In-browser demo

`demo/` builds a copy of `services/dashboard.html` that runs with no
hardware. The page's `fetch('/api/...')` calls are answered in the
browser by JavaScript ports of the dashboard backend,
`mockingbird_calibration.py` (path-loss fit, MLE multilateration) and
`mockingbird_tracks.py` (MAC-rotation tracking, Kalman filter, entity
clustering). The ports keep the Python constants and control flow.

The observations come from a simulated 4 x 4 x 2.5 m room
(`demo/sim/world.js`): 8 leaves at the corners, people walking with
phones, watches, earbuds and tags, fixed devices, neighbors' devices
behind the walls, MAC rotation, multipath shadowing and fading. A
"ground truth" toggle draws the true device positions.

```bash
make demo-serve    # build and serve on http://127.0.0.1:8766
make demo-check    # estimator error against the simulated ground truth
```

`demo/build.py --base /some/path/` sets the URL prefix for the vendored
three.js files when the page is served from a path without a trailing
slash.

## Running the tests

The Python services use only the standard library. The tests need pytest.

```bash
python3 -m venv .venv-test
.venv-test/bin/pip install pytest
.venv-test/bin/python -m pytest -q
```

`tests/test_wire_contract.py` parses the `snprintf` format strings in
the firmware source, so a field rename in the firmware fails the Python
tests.

## Setup

Credentials stay outside the repo. The scripts read them from
`$SECRETS_DIR` (default `~/.config/mockingbird/`):

- `mockingbird-wifi.txt` with `SSID=...` and `PSK=...` lines
- `pi-creds.txt` with a `password: ...` line (Pi sudo password)

Pi:

```bash
MESH_SUBNET=<mesh-subnet>/24 ./scripts/bootstrap-pi-subnet-router.sh <pi-host>
./scripts/deploy-collector.sh <pi-host>
```

Leaf:

```bash
./scripts/gen-esp32-secrets.sh
cd firmware/esp32-wroom-mockingbird
pio run -e usb -t upload                                              # first flash
pio run -e ota -t upload --upload-port mockingbird-<chipid>.local     # later updates
```

`curl http://mockingbird-<chipid>.local/` returns the leaf status,
including an `uplink` block (`connected`, `sent`, `dropped`, `q_depth`).
Leaf positions are entered in the dashboard setup tab or with
`scripts/set-leaf-position.py`.

## Known limitations

- The leaf HTTP endpoints, OTA and the collector port are
  unauthenticated. The system assumes a closed mesh network.
- NimBLE-Arduino 1.4.2 does not expose the advertising channel, so the
  `ch` field is always 0 for now.

## License

MIT. See [LICENSE](LICENSE).
