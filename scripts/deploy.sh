#!/usr/bin/env bash
# Build and deploy the backend stack. Creates or changes AWS resources.
# Keys come from the environment or a git-ignored .env file (see .env.example).
# The website sync to S3 is added in step 3.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f .env ]; then set -a; . ./.env; set +a; fi
: "${DEVICE_API_KEY:?set DEVICE_API_KEY in .env or the environment}"
: "${ADMIN_API_KEY:?set ADMIN_API_KEY in .env or the environment}"

STACK="${STACK_NAME:-fass-ai}"
REGION="${AWS_REGION:-us-east-1}"

# The Lambda package carries its own copy of the contract.
cp docs/payload.schema.json backend/src/common/payload.schema.json

sam build --template backend/template.yaml
sam deploy \
  --stack-name "$STACK" \
  --region "$REGION" \
  --resolve-s3 \
  --capabilities CAPABILITY_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides "DeviceApiKey=$DEVICE_API_KEY" "AdminApiKey=$ADMIN_API_KEY"

aws cloudformation describe-stacks --stack-name "$STACK" --region "$REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text
