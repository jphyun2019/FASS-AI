# FASS-AI: how busy are campus study spots?

Duke ECE 655 (Full-Stack IoT) project. Small sensors in study spots count
nearby Bluetooth devices and measure sound. A serverless AWS backend turns
the counts into a busyness percentage, and a website shows every spot on a
live map.

**Live site:** https://fass-ai-webbucket-t0ksgbc8bhna.s3.us-east-1.amazonaws.com/index.html

## How it works

```text
ESP32-S3 sensor ──HTTPS──▶ API Gateway ──▶ Lambda ingest ──▶ DynamoDB
 (BLE scan + mic,                         Lambda api    ◀──┘   ▲
  every 2–5 min)          website (S3) ◀─ GET /v1/...          │
                                          Lambda calibrate (hourly)
```

1. **Sensor** (Seeed XIAO ESP32S3 Sense on a LiPo battery): wakes, scans
   Bluetooth for 10 s, samples the microphone, uploads one JSON reading,
   then deep-sleeps. It sends counts per signal-strength bin, never device
   addresses. Readings that fail to upload are kept in RTC memory and resent.
2. **Backend** (AWS SAM): `ingest` checks the API key and payload and stores
   it. `api` serves readings, devices and CSV. `calibrate` runs hourly: it
   subtracts each spot's quietest hour at night, then fits a signal cutoff so
   the busiest time seen matches the spot's capacity.
3. **Website** (plain HTML/CSS/JS, MapLibre, Chart.js): a map with one pin per
   spot, busyness levels (Empty to Packed), and charts of busyness, sound and
   devices by distance. Team tools show sensor health and calibration.

The full design, payload contract and API reference are in
[docs/design.md](docs/design.md).

## Repository layout

```text
firmware/             PlatformIO project for the sensor
  include/config.h      interval, scan length, signal bins (all settings)
  include/secrets.example.h  template for the git-ignored secrets.h
  src/main.cpp          wake → scan → upload → sleep cycle
  src/ble_scan.cpp, sound.cpp, features.cpp, uploader.cpp, rtc_store.cpp
  test/                 unit tests for features.cpp (run natively)
backend/
  template.yaml         AWS SAM stack: API, Lambdas, tables, website bucket
  src/ingest/ api/ calibrate/   Lambda handlers
  src/common/           storage, schema checks, calibration math
  scripts/              set_location.py, simulate_devices.py, fill_gap.py
  tests/                pytest suite (DynamoDB mocked with moto)
web/                  the website (index.html, app.js, style.css) and its tests
docs/                 design.md, payload.schema.json, sample_payload.json
scripts/              deploy.sh (backend + website), flash.sh (one sensor)
```

## Setup

**Requirements:** Python 3.11+, Node 18+ (website tests), the AWS CLI with
credentials, the SAM CLI, and PlatformIO for the firmware
(`brew install aws-sam-cli platformio`).

```sh
python3 -m venv .venv
.venv/bin/pip install -r backend/requirements-dev.txt
cp .env.example .env        # fill in DEVICE_API_KEY and ADMIN_API_KEY (openssl rand -hex 24)
```

**Deploy the backend and website** (creates the `fass-ai` stack in
`us-east-1` and prints the API and website URLs):

```sh
./scripts/deploy.sh
```

If your API URL differs, set `API_BASE` at the top of `web/app.js` and
deploy again.

**Flash a sensor:** copy `firmware/include/secrets.example.h` to
`secrets.h` and fill in WiFi, `API_URL` and `DEVICE_API_KEY`. Plug the board
in, hold BOOT, tap RESET, release BOOT, then:

```sh
./scripts/flash.sh          # production build; prints the device ID and WiFi MAC
```

Press RESET to start it. The device registers itself on its first upload.
Give it a place on the map with `backend/scripts/set_location.py` (needs
`ADMIN_API_KEY`) or the website's Team tools.

**No hardware?** `backend/scripts/simulate_devices.py` posts fake readings in
the real format.

## Tests

```sh
.venv/bin/pytest backend/tests        # handlers, payload contract, calibration
node --test web/                       # website helpers
cd firmware && pio test -e native      # features.cpp
```

## Notes

- **Privacy:** Bluetooth addresses never leave the sensor; only counts are
  uploaded, and ingest rejects anything that looks like a MAC address.
- **Secrets:** `.env` and `firmware/include/secrets.h` are git-ignored.
- **Gaps:** `backend/scripts/fill_gap.py` can fill stretches when a sensor
  was off with estimates from nearby days. Those readings are marked
  `imputed: true` (a CSV column), and calibration ignores them.
- **Battery:** at a 2-minute interval a 1,200 mAh cell lasts about half a
  day; see design.md section 4.
