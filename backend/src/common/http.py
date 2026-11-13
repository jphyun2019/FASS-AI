"""Small helpers for API Gateway HTTP API (payload format 2.0) events."""
import base64
import hmac
import json
import time


def now_ms():
    return int(time.time() * 1000)


def response(status, body, headers=None):
    return {
        "statusCode": status,
        "headers": {"content-type": "application/json", **(headers or {})},
        "body": json.dumps(body),
    }


def error(status, code, message):
    return response(status, {"error": code, "message": message})


def body_text(event):
    body = event.get("body") or ""
    if event.get("isBase64Encoded"):
        body = base64.b64decode(body).decode("utf-8", errors="replace")
    return body


def _reject_constant(name):
    raise ValueError(f"{name} is not allowed")


def parse_json(text):
    """Strict JSON: NaN and Infinity are rejected. Raises ValueError."""
    try:
        return json.loads(text, parse_constant=_reject_constant)
    except RecursionError as exc:
        raise ValueError("nesting too deep") from exc


def key_matches(event, expected):
    """True if the x-api-key header equals the expected key. An unset key never matches."""
    given = (event.get("headers") or {}).get("x-api-key") or ""
    if not expected or not given:
        return False
    return hmac.compare_digest(given.encode(), expected.encode())
