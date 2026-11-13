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

Not built yet (steps 4 to 7 of the plan).
