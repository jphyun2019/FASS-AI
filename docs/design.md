# Campus Occupancy: Design Doc and Implementation Plan (Phase 1)

Nov 13, 2026 · @Jonathan Hyun

## 1. Scope

Phase 1 gets real sensor numbers from four modules (five were planned; module 5 was dropped on Dec 1, 2026) onto a web page, end to end, with no model in between.

| In phase 1 | Deferred or dropped |
| --- | --- |
| Firmware for the XIAO ESP32S3 Sense: Bluetooth (BLE) device counts and sound level features | Camera person detection |
| One build that flashes to all four boards | WiFi CSI |
| AWS backend: ingest endpoint, storage, read API | ML models (a busyness percentage with per-location baselines was added on Dec 2, 2026, section 6.4) |
| Test website showing raw readings per device | Mobile app and campus map |
| A device simulator so backend and website can be built before hardware works | Ground-truth label collection tooling |
|  | WiFi sniffing and any MAC tracking (dropped, not planned) |

Backend processing in phase 1 is limited to validation and outlier flagging. Readings are stored raw so later smoothing and normalization can be changed without losing data.

## 2. Decisions and remaining risks

The main design choices were settled on Nov 13, 2026. The battery module is now the largest risk.

| Topic | Decision |
| --- | --- |
| Device counting | BLE advertisements only. No WiFi sniffing and no MAC tracking |
| Backend | Serverless: API Gateway, Lambda, DynamoDB |
| Power | Battery only, deep sleep between readings |
| Reading interval | Every 5 minutes (2 minutes on Dec 1, 2026 only; back to 5 for battery) |
| AWS account | Jonny's personal account |
| Battery | 1,200 mAh USB-C rechargeable LiPo module with 3.3 V and 5 V outputs |

**2.1 Privacy.** A Bluetooth address identifies a person's device, so the design keeps the proposal's promise that only numbers are uploaded. Addresses live only in RAM for the 10 second scan and are wiped before upload. No address, hashed or not, is uploaded, logged in production builds, or stored. Debug builds print counts and signal strength only.

**2.2 Battery module and deep sleep.** Many battery modules with a regulated USB output switch themselves off when the load falls below a few tens of milliamps. A board in deep sleep draws far less than that. If this module behaves that way, the board loses power during sleep and never wakes. This must be tested in step 4, before any sleep code is written. Section 4.6 lists the fallbacks.

*Result, Nov 19, 2026:* powered through the board's USB-C port, one module kept a board running through 10 deep-sleep cycles of 60 seconds each (10 minutes) without shutting off. The step 7 24-hour run will confirm it over a longer period.

**2.3 BLE counts are a proxy.** Phones rotate their Bluetooth address every several minutes, and one person may carry several advertising devices (phone, watch, earbuds). Within a 10 second scan each device still counts once, so the number tracks activity, but it is not a head count. The payload records how many addresses are random-type so this can be studied later.

**2.4 Campus WiFi.** Dukeblue uses enterprise login, which is awkward on an ESP32. DukeOpen is the unsecured network meant for devices that cannot join Dukeblue, and each device must be registered before first use ([Duke OIT](https://oit.duke.edu/service/dukeopen-network/)). Registration is by MAC address through [DukeReg](https://oit.duke.edu/help/articles/kb0013090/). Plan: register all five boards, and build against a phone hotspot first so firmware work is not blocked. Not yet confirmed: that DukeOpen has coverage in each target room and lets a device POST to AWS.

**2.5 One radio.** WiFi and Bluetooth share a single 2.4 GHz radio and take turns ([Espressif coexistence guide](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-guides/coexist.html)). The firmware finishes the BLE scan and shuts Bluetooth down before it starts WiFi for the upload.

**2.6 ML on a serverless backend.** The planned models (GMM, k-means, linear regression, SVM, gradient boosting) are small. Training happens in a notebook from the CSV export, and the saved model is scored in a Lambda. Lambda limits (15 minutes per run, no GPU) do not affect models of this size.

## 3. Architecture

Data moves in one direction, from module to web page, in five hops.

1. **Module** wakes on a timer, scans BLE while sampling sound and reduces everything to about 10 numbers.
2. **Upload**: the module joins WiFi and sends one JSON document by HTTPS POST with an API key header.
3. **Ingest Lambda** (behind API Gateway) checks the key, validates the fields, stamps the server time, flags out-of-range values, and writes the reading to DynamoDB.
4. **Read API Lambda** serves the device list, latest readings, and time series as JSON.
5. **Test website** (one static page) polls the read API every 60 seconds and draws tables and charts.

Design choices that follow from this:

- **HTTPS POST, not MQTT.** AWS IoT Core needs a certificate per device. A shared API key over HTTPS is enough for five modules and is easy to test with curl.
- **Server-side timestamps.** The module has no clock after deep sleep. The server stamps each reading on arrival, minus an `age_s` field for readings that were buffered after a failed upload.
- **One firmware build.** Each board derives its ID from its factory MAC address. Location names live in the backend, so moving a module needs no reflash.
- **Simulator first.** A script posts fake readings in the real format, so the backend and website can be finished and tested before any board works.

## 4. Firmware design

Each module runs one short cycle every 5 minutes (configurable) and sleeps the rest of the time. A cycle takes about 12 seconds.

**Toolchain.** PlatformIO with the Arduino-ESP32 core, board `seeed_xiao_esp32s3`, and NimBLE-Arduino for BLE scanning. PlatformIO runs from the command line, so Claude Code can build and flash with `pio run -t upload`.

### 4.1 Wake cycle

| Phase | Duration | Radio | What happens |
| --- | --- | --- | --- |
| 1. BLE scan + sound | 10 s | Bluetooth | Passive BLE scan and microphone sampling run together |
| 2. Upload | 3 to 6 s | WiFi | Bluetooth off, join network, HTTPS POST, read response |
| 3. Deep sleep | rest of interval | Off | Timer wake after `interval_s` minus time spent awake |

All durations and the interval are constants in `config.h`.

### 4.2 BLE scan

- Passive scan (the module never transmits), duplicates filtered per address.
- For each address seen, keep the strongest RSSI and whether the address type is random.
- Output: `total` unique addresses, `strong` count at or above the RSSI threshold (default -70 dBm), `random_addr` count, and a count per 5 dB signal bin from -40 to -100 dBm.
- The -70 dBm threshold for "likely in the same room" is a starting guess. It needs tuning per room.

Addresses are held in a fixed 1,000-entry table in RAM that is cleared before upload. If it fills, the payload sets `overflow: true`. The table started at 500 entries and was raised on Nov 19, 2026, after a busy indoor scan saw 465 unique addresses.

### 4.3 Sound

- The onboard PDM microphone is on GPIO42 (clock) and GPIO41 (data), read through I2S at 16 kHz, 16-bit mono ([Seeed wiki](https://wiki.seeedstudio.com/xiao_esp32s3_sense_mic/)).
- The first 300 ms after mic start are discarded. The rest is cut into 125 ms frames and each frame is reduced to one level in dBFS. Audio samples are overwritten frame by frame and never stored.
- Output: `avg_dbfs` (energy average), `background_dbfs` (10th percentile frame), `peak_dbfs`, `std_db` (spread across frames).
- Values are dBFS, relative to the microphone's maximum, not calibrated decibels. That is fine for a relative score. A real dB SPL figure needs a calibration against a reference meter.

### 4.4 Upload and failure handling

- Device ID is `xiao-` plus the last 6 hex digits of the factory MAC.
- WiFi channel and access point address are cached in RTC memory to shorten reconnects.
- Connect timeout 8 s, HTTP timeout 8 s. On failure the reading goes into a small ring buffer in RTC memory (8 readings) and is sent on the next successful wake with its `age_s`.
- Every payload carries `seq`, a counter that survives deep sleep, so gaps are visible on the server.

### 4.5 Configuration and flashing

- `secrets.h` (git-ignored) holds WiFi SSID, optional password, API URL, and API key. `secrets.example.h` is committed.
- All four boards get the same binary. `scripts/flash.sh` builds once and uploads to whichever board is plugged in, then prints its device ID and MAC (needed for DukeReg).
- A `DEV_MODE` build flag replaces deep sleep with a plain delay and keeps serial output on. Without it, the USB serial port disappears each time the board sleeps, which makes debugging painful.
- A board in deep sleep will not accept a flash. Hold the BOOT button while plugging it in to force download mode.

### 4.6 Battery

The batteries are 1,200 mAh USB-C LiPo modules with regulated 3.3 V and 5 V outputs. At about 15 seconds awake per 5 minute cycle and roughly 100 mA while awake, a module should last about 6 days on paper, assuming a 15% conversion loss. None of this is measured yet.

Measured on Dec 1, 2026: a wake takes 11.4 to 12.4 s (about 22 s when WiFi fails to join), and one board ran 22 one-minute cycles on battery with no gaps. 

Battery result, Dec 1 to 2, 2026, at the 2 minute interval: brownouts began after about 11 h (module 2), 14.5 h (module 1) and 16.5 h (module 4); module 3 was still running at 17 h. Earlier estimates of 3 to 4 days (and the 6 days above) were wrong: they assumed 100 mA awake, ignored standby draw, and treated 1,200 mAh at 3.7 V as if it were at 5 V. The modules started fully charged, so 11 to 16.5 h is an average of about 45 to 70 mA at 5 V, while being awake 10% of the time accounts for only about 10 mA of it. The rest appears to be drawn during sleep (the module's converter, the Sense board, or deep sleep not going as low as expected), so a longer interval alone would add only about 10 to 15%. Sleep current is still unmeasured; a USB power meter on a sleeping board would settle it.

Two properties of this kind of module can break that estimate:

- **Auto shut-off.** If the module turns its output off under light load, the board dies during its first deep sleep. Check this in step 4.
- **Standby draw.** The module's converter uses power while the board sleeps, and that can exceed the board's own sleep current.

If the module shuts off under light load, the fallbacks in order of preference are:

1. Use the module's 3.3 V output, if that rail stays on at low load.
2. Wire a bare LiPo cell to the battery pads on the back of the board, which has its own charging circuit.
3. Replace deep sleep with light sleep and a small keep-alive load, and accept a much shorter runtime.

## 5. Data contract

Every upload is one JSON document of this shape. Firmware, simulator, backend, and website all work from the same schema file (`docs/payload.schema.json`).

```json
{
  "device_id": "xiao-a1b2c3",
  "fw": "0.2.0",
  "seq": 1234,
  "age_s": 0,
  "interval_s": 300,
  "ble": {
    "scan_ms": 10000,
    "total": 42,
    "strong": 11,
    "random_addr": 35,
    "rssi_threshold": -70,
    "overflow": false,
    "rssi_edges": [-40, -45, -50, -55, -60, -65, -70, -75, -80, -85, -90, -95, -100],
    "rssi_counts": [0, 1, 2, 1, 2, 2, 3, 4, 5, 6, 5, 4, 5, 2]
  },
  "sound": {
    "sample_ms": 10000,
    "avg_dbfs": -41.2,
    "background_dbfs": -47.5,
    "peak_dbfs": -22.1,
    "std_db": 3.4
  },
  "sys": {
    "wifi_rssi": -61,
    "awake_ms": 14800,
    "upload_failures": 0,
    "boot": "sleep",
    "dropped": 0
  }
}
```

Rules:

- The server adds `ts` (arrival time minus `age_s`) and `valid`. The device never sends a timestamp.
- Scan durations and thresholds travel with every reading, so readings taken with different settings can be told apart later.
- `ble.rssi_counts` splits `total` by each address's strongest signal into the bins given by `ble.rssi_edges` (strongest first, one more bin than edges). With the bins, the "strong" cutoff can be re-tuned on the server, including for past readings. Ingest flags counts that do not add up to `total`, and a `strong` that disagrees with the bins when `rssi_threshold` is a bin edge.
- `sys.boot` says why the board started this wake: `sleep` (timer), `power` (power-up, reset button, or flash), `brownout` (supply dipped), or `crash` (panic or watchdog). `sys.dropped` counts readings lost to a full retry buffer since power-up.
- Schema version 2 (firmware 0.2.0, Dec 1, 2026) added `rssi_edges`, `rssi_counts`, `boot`, and `dropped`. Version 1 readings were test data only.
- No field may contain a Bluetooth address or any value derived from one.
- New fields may be added. Existing fields are not renamed or removed without bumping `fw` and the schema version.

## 6. AWS backend

The backend is five AWS services (EventBridge runs the hourly job) defined in one AWS SAM template, deployed with `sam deploy` to `us-east-1`.

| Service | Role |
| --- | --- |
| API Gateway (HTTP API) | Public HTTPS endpoint, routes, CORS for the website |
| Lambda `ingest` (Python) | Authenticates, validates, flags, and stores each upload |
| Lambda `api` (Python) | Serves read endpoints and device metadata updates |
| Lambda `calibrate` (Python) | Hourly: recomputes each spot's busyness calibration (section 6.4) |
| DynamoDB | `readings` and `devices` tables, on-demand billing |
| S3 | Hosts the static test website |

### 6.1 Storage

| Table | Partition key | Sort key | Contents |
| --- | --- | --- | --- |
| `readings` | `device_id` | `ts` (epoch milliseconds) | The full payload, plus `received_at`, `valid`, `flags` |
| `devices` | `device_id` | none | Location name, building, latitude, longitude, notes, `last_seen`, latest reading, `max_people`, `max_percent`, `exclude`, `calibration`, `last_charged` |

The `devices` row is updated on every upload, so the website's overview needs one small read instead of a query per device. A device that uploads for the first time gets a row automatically with the location left blank.

### 6.2 Processing in phase 1

- **Auth:** the `x-api-key` header must match the device key held in a Lambda environment variable. One shared key for all modules.
- **Validation:** required fields present, types correct, per the schema. A failed payload gets a 400 and is not stored.
- **Outlier flagging:** values outside plausible ranges (negative counts, counts above the 1,000-entry table size, sound above 0 dBFS) set `valid: false` with a reason in `flags`. The reading is still stored.
- **Duplicates:** a repeated `device_id` + `seq` is ignored, so a retry after a lost response does not create a second row.

Per-location baselines and busyness are a separate step that reads from `readings` (section 6.4).

### 6.3 Cost and safety

- Load is about 1,440 uploads a day and under 200,000 stored readings over a semester. This should fit inside AWS free allowances, but check the account's billing page, since free tier terms depend on when the account was created.
- Set a $5 monthly budget alert on day one.
- Keys are passed as deploy parameters and never committed. Two keys: device (upload) and admin (edit device metadata).
- Read endpoints are open in phase 1. They expose only aggregate counts and sound levels. Add a read key before sharing the URL widely.

### 6.4 Busyness calibration

Every hour, for each spot, in this order (`common/calibration.py`; `weightedDevices` in `web/app.js` uses the same math):

1. **Subtract the minimum distribution.** For each night, take the quietest 60 minutes as a whole distribution over the 14 signal bins, and average the last 7 nights. A day counts only if it has a full hour of readings ending between 3 and 9 AM. Subtract it bin by bin, never below zero.
2. **Solve the max and the cutoff together.** A device at RSSI r counts 1 / (1 + e^(-(r - T) / 3.5 dB)): close devices count about 1, far ones about 0, and those near T in between. `max_people` is the spot's capacity, and the busiest time seen is taken as 90% of it (not the busiest of the year, and a room rarely fills). Each 20 minutes alone has one T at which it weighs `max_people` x 2 devices x 0.9; the strictest of those is the cutoff, and its 20 minutes is the max. Raising T lowers every window, so nothing else can read above it. An older max is kept until a new one beats it. The 3.5 dB width is fixed (4 dB until Dec 2, 2026), since one known max can only determine T. Until Dec 2, 2026 the max was the 20 minutes with the most devices at any strength, which could differ from the busiest close by.
3. **Held max.** A spot can set `max_percent` instead of 90 when its max so far is known to be more or less full. That max is then held, so a busier time reads above it, until `max_percent` is cleared.
4. **Over 100%.** Only a held max can be passed. If any 20 minutes would read over 100% (past 100.5%, so a max held at exactly 100 is not over), T is raised until the busiest reads 95%, which lowers every other reading. That window is saved as `over` and kept until its time is excluded.
5. **Percentage.** The weighted devices now over `max_people` x 2, so the max reads 90% (or `max_percent`), shown from 0 to 100.

A cutoff weaker than -82 dBm is not used, because it counts the rest of the building; the spot shows a device count until a busier time gives a usable one. Invalid, overflowed and brownout readings, and times listed in the spot's `exclude`, do not set a min or max but still appear on charts. A new max changes T for past readings too.

| Spot | `max_people` (capacity) | Setting and T (Dec 2, 2026) |
| --- | --- | --- |
| Carpenter | 50 | `max_percent` 98, -71.4 dBm |
| Gothic | 40 (30 at first) | `max_percent` 98, -71.1 dBm |
| JB's | 80 (70 at first) | `max_percent` 64, -78.3 dBm, fitted to estimates of 80% then 70% at noon |
| Fitzpatrick | 40 | `max_percent` 100 for an event on Dec 2 (12:55 to 1:15 PM), about -68 dBm. Excludes Dec 1 before 8:45 PM, a loud event |

## 7. API

Six endpoints under `/v1`. The mobile app will later use the same read endpoints as the test website.

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `POST /v1/readings` | Device key | Upload one reading (section 5 payload). Returns `201` with the server `ts` |
| `GET /v1/devices` | None | All devices with location, `last_seen`, and latest reading |
| `GET /v1/devices/{id}/readings` | None | Time series for one device. Query: `from`, `to` (epoch ms), `limit` (default 500), `include_invalid` |
| `GET /v1/readings.csv` | None | Same data as CSV for one device or all, for analysis and later model training |
| `PUT /v1/devices/{id}` | Admin key | Set location name, building, coordinates, notes, `max_people`, `max_percent`, `exclude`, `last_charged` |
| `GET /v1/health` | None | Returns `{"ok": true}` and the deployed version |

Example response from `GET /v1/devices`:

```json
{
  "devices": [
    {
      "device_id": "xiao-a1b2c3",
      "location": "Perkins 1st floor",
      "lat": 36.0024,
      "lon": -78.9385,
      "last_seen": 1794585600000,
      "stale": false,
      "latest": { "ble": { "total": 42, "strong": 11 }, "sound": { "avg_dbfs": -41.2, "background_dbfs": -47.5 } }
    }
  ]
}
```

`stale` is true when `last_seen` is older than twice the device's `interval_s`. Errors use `{"error": "<code>", "message": "..."}` with status 400, 401, or 404. The location and coordinates above are placeholders.

## 8. Website

One static page (plain HTML, CSS and JavaScript, Chart.js and Leaflet from CDNs, no build step), redesigned on Dec 1, 2026 for students deciding where to study, with the team's tools kept behind one button.

- **Map:** a full-screen campus map with one pin per spot, switchable between a plain map (OpenFreeMap vector tiles: the colorful "liberty" style in light mode, "dark" with parks and woods tinted green in dark mode, with only street, water and area names kept, so the pins are the only place names) and satellite imagery (Esri World Imagery); neither needs an API key, and the OpenStreetMap raster map stands in if the vector map fails to load. The map is drawn by MapLibre GL, so wheel, trackpad and pinch zoom are smooth and drags glide with momentum; there are no limits on where you can pan or zoom. Clicking anything (a spot row, a pin, the map, or the back button) glides the view back to all spots. A full-screen button fills the screen with the whole page, panels included. Wheel and trackpad zoom has momentum (a custom handler adds zoom speed per wheel event and eases it out around the pointer). With permission, the viewer's own position shows as a pulsing blue dot; it stays in the browser and is never sent to the server. In satellite mode the glass is more opaque so text stays readable. On phones (760 px and narrower) the map fills the screen and the panels become bottom sheets: the spot list peeks and expands from its grip, and the charts slide up in their own sheet when a spot or the Charts button is tapped; tapping the map closes it and glides back to all spots. Phones get lighter blur, no page scroll, and safe-area padding for the notch and home bar. Each pin shows the current busyness, colored by level; an offline spot shows a dash.
- **Board (left panel):** the spots as rows, each with its busyness percentage (a device count until it is calibrated), level, a sparkline of the last hour, and a "delayed" or "offline" note when uploads stop. Each spot has one color, shown as a dot by its name, used in every comparison chart. Delayed means more than two intervals late; offline means 30 minutes of silence.
- **Busyness** is the percentage from section 6.4, the median of the last three readings: Empty below 20%, Available from 20%, Filling from 50%, Full from 75%, Packed above 90% (highlighted on its row and pin). It never uses a cutoff saved in the browser. Noise is ranked against the spot's own last 48 hours, leaving out its `exclude` times, and the -120 dBFS a failed microphone reports is shown as no data, never as quiet.
- **Right panel, All spots (default):** busyness as a percentage, overlaid as smoothed filled lines, then one sound chart where each spot is a translucent band from its background level up to its average, with one shared legend. Hovering shows the nearest reading from each spot.
- **Right panel, one spot (after clicking a row or pin):** for one spot, busyness over time first (hidden until the spot is calibrated), then sound level (average and background), Bluetooth devices by distance as nested filled bands (within about 1, 3, 10 and 30 m, and everything heard, from the signal bins), and the latest signal-strength bins with the baseline removed, each bar split into the part that counts and the rest, with the weighting curve drawn over them, over 1 hour, 2 hours (default), 6 hours, 24 hours, or 7 days. Longer ranges are smoothed by averaging into time buckets: raw readings for 1 hour, then 4 minutes, 10 minutes, 30 minutes, and 2 hours. Every line is labeled at its right end, so no hover is needed to tell series apart. Invalid readings are left out of the charts.
- **Team tools (dialog):** sensor health over 48 hours (readings, missed readings from `seq`, upload failures as the rise of the board's counter within the window, invalid readings, WiFi, awake time, last start reason, dropped readings, firmware, and when the battery was last charged, marked by hand with a button because charging leaves no trace in the readings); the busyness calibration per spot; a cutoff explorer that recounts devices from the signal bins (it changes only its own table);  the edit-location form (admin key asked each time, never saved); the latest payload as JSON; CSV downloads.
- **Data loading:** 48 hours per spot on first load, then every 60 seconds only the last 20 minutes, merged by `ts`, so readings that arrive late from a retry buffer still land in place. The 7 day range is loaded when picked.

The API base URL is one constant at the top of `app.js`. Panels are translucent frosted glass over the map. Switches use a sliding glass pill, and buttons and panels have small spring animations (off under reduced motion). Light and dark themes are chosen by a toggle (starting from the system setting), and the theme, map type and cutoff are remembered per browser. Colors are defined once per theme as CSS variables, and the chart and busyness colors pass the dataviz palette validator in both.

## 9. Repo layout

One repository with three independent parts, so teammates can work on firmware, backend, and website without touching each other's files.

```text
campus-occupancy/
  CLAUDE.md                  project rules for Claude Code (section 12)
  README.md                  setup, deploy, and flash instructions
  docs/
    design.md                export of this document
    payload.schema.json      the data contract
    sample_payload.json
  firmware/
    platformio.ini
    include/
      config.h               interval, scan durations, thresholds
      secrets.example.h      template for the git-ignored secrets.h
    src/
      main.cpp               wake cycle
      ble_scan.cpp / .h
      sound.cpp / .h
      features.cpp / .h      pure math: dBFS, percentiles, unique-address table
      uploader.cpp / .h      WiFi connect, HTTPS POST
      rtc_store.cpp / .h     seq counter, retry buffer, cached WiFi channel
    test/                    host-side unit tests for features.cpp
  backend/
    template.yaml            AWS SAM stack
    src/
      ingest/app.py
      api/app.py
      calibrate/app.py
      common/schema.py, store.py, calibration.py
    tests/
    scripts/
      simulate_devices.py    posts fake readings for 5 devices
      set_location.py
  web/
    index.html
    app.js
    style.css
  scripts/
    flash.sh                 build, upload, print device ID and MAC
    deploy.sh                sam build + deploy, sync web/ to S3
```

`features.cpp` holds no hardware calls, so its math can be unit-tested on a laptop without a board.

## 10. Implementation plan

Nine steps, each ending in a check a person can run. Claude Code should stop after each step, show the result, and wait for a go-ahead. The backend comes first so every firmware step has somewhere real to send data.

**Before step 1 (people, not Claude Code):**

- [ ] Install the AWS CLI and SAM CLI and configure credentials for the personal AWS account on the machine Claude Code runs on
- [ ] Set a $5 AWS budget alert
- [ ] Install PlatformIO and confirm one board shows up over USB
- [ ] Pick the five locations

| Step | What gets built | Done when |
| --- | --- | --- |
| 1. Scaffold and contract | Repo layout, `CLAUDE.md`, payload schema, sample payload | The sample payload validates against the schema in a test |
| 2. Backend | SAM stack, both tables, ingest and read Lambdas, unit tests, `simulate_devices.py` | `curl` POST returns 201, `GET /v1/devices` shows it, a bad key returns 401, a bad payload returns 400 |
| 3. Test website | Overview, charts, health strip, raw view, CSV, deployed to S3 | The simulator runs for 10 minutes and five fake devices appear with moving charts |
| 4. Board bring-up, sound, battery check | PlatformIO project, device ID print, mic sampling, sound features over serial in `DEV_MODE`. A 20-line sleep test: blink, deep sleep 60 s, repeat, run from the battery module | Quiet room versus clapping changes `avg_dbfs` and `std_db` in the expected direction. The board keeps waking on battery for 30 minutes, or the module is confirmed to shut off and a fallback from section 4.6 is chosen |
| 5. BLE scan | Passive scan, counts by RSSI and address type | Counts roughly match a phone scanner app (nRF Connect) in the same spot, and drop when you move to an empty room |
| 6. Upload | WiFi connect, HTTPS POST, full payload, tested on a phone hotspot. Run directly on DukeOpen instead (Dec 1, 2026), since the first board was already registered | A real reading from the board appears on the website |
| 7. Sleep, retries, battery | Deep sleep cycle, RTC retry buffer, `seq`, production build | One board runs 24 hours on battery with no gaps longer than two intervals. Turning the hotspot off for 15 minutes loses no readings. Battery runtime is recorded. Shortened on Dec 1, 2026: 22 minutes on battery with no gaps, a forced-failure build plus a real WiFi dropout for the retry buffer, and runtime estimated from awake time |
| 8. Campus network | Register MACs in DukeReg, switch to DukeOpen | The board uploads from at least two target rooms. Skipped on Dec 1, 2026: boards already upload over DukeOpen, but WiFi in the target rooms is untested (one test spot read -89 dBm, where joins start failing) |
| 9. Deploy four | Flash all boards, set locations through the website, place modules | All four report for 48 hours. Team reviews the charts and tunes the RSSI threshold. Dec 1, 2026: modules 1 to 4 flashed and uploading (xiao-af3838, xiao-af386c, xiao-af37a8, xiao-af3830) |

Steps 2 to 3 and steps 4 to 5 do not depend on each other, so two people can run them in parallel. Step 8 has the most outside risk (network coverage and registration), so start the DukeReg registration during step 4.

**After phase 1:** a label entry form for occupancy counts, backend smoothing and baseline normalization, the unsupervised and supervised models, camera and CSI features, and the mobile app.

## 11. Open questions and uncertainties

These are the points where this doc is guessing. None blocks steps 1 to 3.

**Need an answer from the team or course staff**

- [ ] Which five locations?
- [ ] Does anyone on the course staff need to approve placing modules in libraries? BLE scanning is passive and common, but leaving hardware in a building may need a sign-off.
- [x] How does the battery module connect to the board: USB-C cable into the board's port, or wires from its 3.3 V or 5 V pins? *USB-C cable into the board's port (Nov 19, 2026).*

**Need a measurement**

- Whether the battery module keeps its output on while the board is in deep sleep (section 2.2). This decides the power design. *Measured Nov 19, 2026: it stays on for at least 10 minutes of sleep cycles. See section 2.2.*
- Real battery runtime. Awake current, board sleep current with the Sense board attached, and the module's standby draw are all unmeasured.
- Whether DukeOpen works from an ESP32 in each room and allows HTTPS to AWS.
- The right RSSI threshold for "in this room". The default of -70 dBm is a guess and will differ between a large reading room and a small lounge.
- Whether radio activity during the BLE scan raises the microphone's noise floor. If it does, sound sampling moves to its own 5 second phase before the radio starts.
- Whether a 10 second sound sample every 5 minutes is representative. A short burst of noise can dominate one sample.
- How many Bluetooth devices one person carries. Working assumption (Dec 1, 2026): about 2 in every room, since students carry a laptop as well as a phone, so people ≈ (devices nearby minus the room's empty-room count) / 2. Connected earbuds mostly do not advertise and are not counted. To be checked against a few hand headcounts per room.

**Known gaps in the design**

- Battery level is not reported. The module hands the board a regulated voltage, so the board cannot see how much charge is left. A dead battery will look the same as a network failure on the website. The health strip's last-seen time is the only warning.
- The firmware uses one shared API key. Anyone who pulls it from a board can post fake readings. Acceptable for a class project, not for anything public.
- Modules need a case and a mounting plan that keeps the microphone port open. Not covered here.

## 12. Kickoff prompt for Claude Code

Save this document as `docs/design.md` in an empty repo, then start Claude Code there with the prompt below. It also works as the starting content for `CLAUDE.md`.

```text
Read docs/design.md in full before doing anything. It is the design doc for
phase 1 of a campus occupancy IoT project: ESP32 firmware (BLE device counts
and sound levels), a serverless AWS backend, and a test website.

Rules for this project:
- Follow the implementation plan in section 10 in order. Do one step at a
  time. At the end of each step, show me what you built and the result of
  the step's check, then stop and wait for me to confirm before continuing.
- The payload in section 5 is the contract. Do not rename or remove fields.
  If you think it needs to change, stop and ask.
- Bluetooth addresses never leave the device: not in payloads, not in logs,
  not in production serial output. Counts only. No WiFi sniffing.
- Never commit secrets. WiFi credentials and API keys go in git-ignored
  files or deploy parameters.
- Before running anything that creates or changes AWS resources, or that
  flashes a board, tell me the exact command and wait for approval.
- If something in the design will not work with the actual hardware,
  library versions, or AWS behavior, say so right away. Do not quietly
  design around it.
- Keep firmware settings (interval, scan durations, RSSI threshold) in
  firmware/include/config.h, not scattered in code.
- Write unit tests for backend handlers and for firmware/src/features.cpp.

Start with step 1: create the repo layout from section 9, CLAUDE.md with
these rules, docs/payload.schema.json, docs/sample_payload.json, and a
test that validates the sample against the schema. Then stop.
```

## Sources

- [Seeed Studio wiki: XIAO ESP32S3 Sense microphone](https://wiki.seeedstudio.com/xiao_esp32s3_sense_mic/) (microphone pins and I2S setup)
- [Duke OIT: DukeOpen network](https://oit.duke.edu/service/dukeopen-network/) (device network and registration requirement)
- [Duke OIT: registering a device with DukeReg](https://oit.duke.edu/help/articles/kb0013090/)
- [Espressif: RF coexistence guide](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-guides/coexist.html) (shared 2.4 GHz radio)
- IoT Project Proposal (project file)

Battery figures, AWS cost expectations, and the notes on battery module behavior are from general knowledge and are approximate until measured.
