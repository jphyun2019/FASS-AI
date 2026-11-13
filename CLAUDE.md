# Campus occupancy (FASS-AI), phase 1

Read `docs/design.md` in full before doing anything. It is the design doc for
phase 1 of a campus occupancy IoT project: ESP32 firmware (BLE device counts
and sound levels), a serverless AWS backend, and a test website.

## Rules for this project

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
  `firmware/include/config.h`, not scattered in code.
- Write unit tests for backend handlers and for `firmware/src/features.cpp`.

## Where things are

- `docs/payload.schema.json` is the data contract; `docs/sample_payload.json`
  is the reference example. The schema checks presence and types only. Range
  problems are flagged by ingest (`valid: false`), not rejected.
- `firmware/`, `backend/`, `web/` are independent parts (section 9).

## Running tests

```sh
python3 -m venv .venv                                   # once
.venv/bin/pip install -r backend/requirements-dev.txt   # once
.venv/bin/pytest backend/tests
```
