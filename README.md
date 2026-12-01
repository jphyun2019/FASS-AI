# FASS-AI
Duke CS/ECE 655 Full-Stack-IoT Project

Campus occupancy from BLE device counts and sound levels. Phase 1 design and
plan: [docs/design.md](docs/design.md).

- Test website: https://fass-ai-webbucket-t0ksgbc8bhna.s3.us-east-1.amazonaws.com/index.html
- API: https://ahkyaf9fl7.execute-api.us-east-1.amazonaws.com (endpoints in design.md section 7)

## Setup

```sh
python3 -m venv .venv
.venv/bin/pip install -r backend/requirements-dev.txt
cp .env.example .env    # then fill in both keys; .env is git-ignored
```

Deploying also needs the AWS CLI with credentials and the SAM CLI
(`brew install aws-sam-cli`).

## Tests

```sh
.venv/bin/pytest backend/tests   # backend handlers and the payload contract
node --test web/                 # website helpers
```

## Deploy

```sh
./scripts/deploy.sh
```

Builds and deploys the `fass-ai` stack to `us-east-1` (API, Lambdas, tables,
website bucket), uploads `web/`, and prints both URLs. It creates or changes
AWS resources.

## Simulate devices

```sh
set -a; . ./.env; set +a
python3 backend/scripts/simulate_devices.py \
  --url https://ahkyaf9fl7.execute-api.us-east-1.amazonaws.com --interval 10
```

Posts fake readings for five devices until stopped with Ctrl-C.

## Firmware

Needs PlatformIO (`brew install platformio`). Board: Seeed XIAO ESP32S3
Sense. All settings are in `firmware/include/config.h`. The network and
device API key go in `firmware/include/secrets.h`, which is git-ignored: copy
`secrets.example.h` and fill in `API_URL` and `DEVICE_API_KEY` (the same key
as in `.env`).

```sh
cd firmware
pio test -e native                      # unit tests for src/features.cpp
pio run -e prod -t upload               # what the modules run
pio run -e dev -t upload && pio device monitor
pio run -e retrytest -t upload          # retry buffer check, see below
pio run -e sleeptest -t upload          # battery check, see below
```

The `prod` build takes one reading per wake: a 10 second BLE scan and sound
sample, then an upload over WiFi, then deep sleep for the rest of the 2
minutes. It prints nothing. Readings that fail to upload wait in RTC memory
(up to 8) and go out on the next successful wake with their `age_s`.

The `dev` build takes one reading a minute: a 10 second BLE scan and sound
sample, then an upload over WiFi. It prints the counts, sound levels, the
upload result, and a bar graph of Bluetooth signal strength. To read a board's WiFi MAC (for DukeReg)
without flashing it: `pio pkg exec -p tool-esptool -- esptool read-mac`.

The `retrytest` build is `prod` with a 60 second interval whose first three
uploads after power-up are skipped on purpose. On the fourth wake all four
readings should reach the server, 60 seconds apart, with `age_s` of about
180, 120, 60, and 0.

The `sleeptest` build checks that the battery module keeps the board powered
through deep sleep. The board wakes every 60 seconds and blinks once. Each
power-up or reset starts a new run. After 30 minutes on battery, connect USB
and open `pio device monitor`. For 15 seconds after power-up it prints the
wake count of the last five runs, newest first. The battery run is the first
of the earlier runs. Pressing RESET adds a run but keeps the earlier counts.

To flash a module, put it in download mode (plug it into this computer, hold
B, tap R, release B), run `./scripts/flash.sh`, then press R to start it. The
script prints the device ID and the WiFi MAC to register on DukeReg.

A board in deep sleep will not accept a flash. Hold BOOT while plugging it
in, or hold BOOT, press and release RESET, then release BOOT.
