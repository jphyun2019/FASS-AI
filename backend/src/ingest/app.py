"""POST /v1/readings: authenticate, validate, flag, and store one upload."""
import decimal
import os

from botocore.exceptions import ClientError

from common import http, schema, store

MAX_BODY_BYTES = 4096  # a real payload is about 400 bytes


def handler(event, context):
    if not http.key_matches(event, os.environ.get("DEVICE_API_KEY")):
        return http.error(401, "unauthorized", "missing or wrong x-api-key")

    text = http.body_text(event)
    if len(text.encode()) > MAX_BODY_BYTES:
        return http.error(400, "payload_too_large", f"body exceeds {MAX_BODY_BYTES} bytes")
    try:
        payload = http.parse_json(text)
    except ValueError as exc:
        return http.error(400, "invalid_json", str(exc))

    problems = schema.validate(payload)
    if problems:
        return http.error(400, "invalid_payload", "; ".join(problems))

    if schema.contains_address(payload):
        return http.error(400, "address_not_allowed", "payload contains something that looks like a MAC address")

    # 1234.0 is a valid JSON integer; store and compare it as 1234.
    payload = store.from_dynamo(store.to_dynamo(payload))
    flags = schema.flag_outliers(payload)
    received_at = http.now_ms()
    ts = received_at - max(payload["age_s"], 0) * 1000
    device_id, seq = payload["device_id"], payload["seq"]

    try:
        existing = store.find_duplicate(device_id, seq, ts)
        if existing is not None:
            return http.response(200, {"ts": existing, "duplicate": True})
        reading = {**payload, "ts": ts, "received_at": received_at, "valid": not flags, "flags": flags}
        reading["ts"] = store.put_reading(reading)
        store.touch_device(reading)
    except decimal.DecimalException as exc:
        # Numbers DynamoDB cannot hold (for example 1e300 or a 60-digit integer).
        return http.error(400, "invalid_payload", f"value cannot be stored: {type(exc).__name__}")
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ValidationException":
            return http.error(400, "invalid_payload", "value cannot be stored")
        raise

    return http.response(201, {"ts": reading["ts"], "valid": reading["valid"], "flags": flags})
