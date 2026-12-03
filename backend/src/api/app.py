"""Read endpoints and device metadata updates (design.md section 7)."""
import csv
import io
import os
from datetime import datetime, timezone

from common import http, store

DEFAULT_LIMIT = 500
# Keeps responses well under Lambda's 6 MB response limit, including a CSV of
# all five devices. Use from/to to page through more.
MAX_LIMIT = 5000

META_TEXT = ("location", "building", "notes")
META_RANGE = {"lat": 90, "lon": 180}
META_TIME = ("last_charged",)  # epoch ms, set by hand: charging leaves no trace in the readings
META_CALIBRATION = ("max_people", "max_percent", "exclude")  # inputs to common/calibration.py
MAX_EXCLUDE = 20

CSV_COLUMNS = [
    "device_id", "ts", "time_utc", "received_at", "valid", "imputed", "flags", "fw", "seq", "age_s", "interval_s",
    "ble.scan_ms", "ble.total", "ble.strong", "ble.random_addr", "ble.rssi_threshold", "ble.overflow",
    "ble.rssi_edges", "ble.rssi_counts",
    "sound.sample_ms", "sound.avg_dbfs", "sound.background_dbfs", "sound.peak_dbfs", "sound.std_db",
    "sys.wifi_rssi", "sys.awake_ms", "sys.upload_failures", "sys.boot", "sys.dropped",
]


class BadRequest(Exception):
    pass


def _integer(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _check_calibration_field(name, value):
    if value is None:
        return
    if name == "max_people":
        if not (_integer(value) and 1 <= value <= 10_000):
            raise BadRequest("max_people must be a whole number from 1 to 10000, or null")
    elif name == "max_percent":
        if not (_integer(value) and 1 <= value <= 100):
            raise BadRequest("max_percent must be a whole number from 1 to 100, or null")
    elif not (isinstance(value, list) and len(value) <= MAX_EXCLUDE and all(
            isinstance(x, dict) and set(x) == {"from", "to"} and _integer(x["from"]) and _integer(x["to"])
            and 0 <= x["from"] < x["to"] < 10**14 for x in value)):
        raise BadRequest(f'exclude must be at most {MAX_EXCLUDE} {{"from": ms, "to": ms}} times, or null')


def handler(event, context):
    route = ROUTES.get(event.get("routeKey"))
    if route is None:
        return http.error(404, "not_found", "no such route")
    try:
        return route(event)
    except BadRequest as exc:
        return http.error(400, "invalid_request", str(exc))


def _device_view(row, now):
    last_seen = row.get("last_seen")
    interval_s = row.get("interval_s") or 0
    return {
        "device_id": row["device_id"],
        "location": row.get("location"),
        "building": row.get("building"),
        "lat": row.get("lat"),
        "lon": row.get("lon"),
        "notes": row.get("notes"),
        "last_charged": row.get("last_charged"),
        "max_people": row.get("max_people"),
        "max_percent": row.get("max_percent"),
        "exclude": row.get("exclude") or [],
        "calibration": row.get("calibration"),
        "last_seen": last_seen,
        "interval_s": row.get("interval_s"),
        "stale": last_seen is None or now - last_seen > 2 * interval_s * 1000,
        "latest": row.get("latest"),
    }


def _range_params(event, default_limit=DEFAULT_LIMIT):
    q = event.get("queryStringParameters") or {}

    def integer(name, default=None):
        if q.get(name) in (None, ""):
            return default
        try:
            return int(q[name])
        except ValueError:
            raise BadRequest(f"{name} must be an integer")

    limit = integer("limit", default_limit)
    if not 1 <= limit <= MAX_LIMIT:
        raise BadRequest(f"limit must be between 1 and {MAX_LIMIT}")
    return {
        "ts_from": integer("from"),
        "ts_to": integer("to"),
        "limit": limit,
        "include_invalid": (q.get("include_invalid") or "").lower() in ("1", "true", "yes"),
    }


def health(event):
    return http.response(200, {"ok": True, "version": os.environ.get("APP_VERSION", "dev")})


def list_devices(event):
    now = http.now_ms()
    return http.response(200, {"devices": [_device_view(d, now) for d in store.list_devices()]})


def device_readings(event):
    device_id = event["pathParameters"]["id"]
    params = _range_params(event)
    if store.get_device(device_id) is None:
        return http.error(404, "not_found", f"unknown device {device_id}")
    readings, truncated = store.query_readings(device_id, **params)
    return http.response(200, {
        "device_id": device_id, "count": len(readings),
        "truncated": truncated,  # true: older readings in the range were left out; narrow from/to
        "readings": readings,
    })


def _csv_cell(reading, column):
    value = reading
    for part in column.split("."):
        value = value.get(part) if isinstance(value, dict) else None
    if column == "flags":
        return ";".join(value or [])
    if column == "imputed":  # only estimated readings carry it
        return "true" if value else "false"
    if isinstance(value, list):  # rssi_edges / rssi_counts: "-40;-45;..."
        return ";".join(str(v) for v in value)
    if isinstance(value, bool):
        return "true" if value else "false"
    return "" if value is None else value


def readings_csv(event):
    params = _range_params(event, default_limit=MAX_LIMIT)  # limit is per device
    device_id = (event.get("queryStringParameters") or {}).get("device_id")
    if device_id:
        if store.get_device(device_id) is None:
            return http.error(404, "not_found", f"unknown device {device_id}")
        device_ids = [device_id]
    else:
        device_ids = [d["device_id"] for d in store.list_devices()]

    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(CSV_COLUMNS)
    truncated = False
    for dev in device_ids:
        readings, cut = store.query_readings(dev, **params)
        truncated = truncated or cut
        for r in readings:
            r["time_utc"] = datetime.fromtimestamp(r["ts"] / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            writer.writerow([_csv_cell(r, c) for c in CSV_COLUMNS])
    return {
        "statusCode": 200,
        "headers": {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": f'attachment; filename="readings-{device_id or "all"}.csv"',
            # "true" means a device had more than `limit` rows in the range and
            # its oldest were left out. Page with from/to to get everything.
            "x-truncated": "true" if truncated else "false",
        },
        "body": out.getvalue(),
    }


def put_device(event):
    if not http.key_matches(event, os.environ.get("ADMIN_API_KEY")):
        return http.error(401, "unauthorized", "missing or wrong x-api-key")
    try:
        body = http.parse_json(http.body_text(event))
    except ValueError as exc:
        raise BadRequest(f"invalid JSON: {exc}")
    if not isinstance(body, dict) or not body:
        raise BadRequest("body must be a JSON object with at least one field")
    for name, value in body.items():
        if name in META_TEXT:
            if value is not None and not (isinstance(value, str) and len(value) <= 200):
                raise BadRequest(f"{name} must be a string of at most 200 characters, or null")
        elif name in META_RANGE:
            numeric = isinstance(value, (int, float)) and not isinstance(value, bool)
            if value is not None and not (numeric and abs(value) <= META_RANGE[name]):
                raise BadRequest(f"{name} must be a number within ±{META_RANGE[name]}, or null")
        elif name in META_TIME:
            if value is not None and not (_integer(value) and 0 < value <= http.now_ms() + 3_600_000):
                raise BadRequest(f"{name} must be a time in epoch milliseconds that is not in the future, or null")
        elif name in META_CALIBRATION:
            _check_calibration_field(name, value)
        else:
            allowed = META_TEXT + tuple(META_RANGE) + META_TIME + META_CALIBRATION
            raise BadRequest(f"unknown field {name}; allowed: {', '.join(allowed)}")

    row = store.update_device_meta(event["pathParameters"]["id"], body)
    if row is None:
        return http.error(404, "not_found", "unknown device; it must upload once before it can be edited")
    return http.response(200, _device_view(row, http.now_ms()))


ROUTES = {
    "GET /v1/health": health,
    "GET /v1/devices": list_devices,
    "GET /v1/devices/{id}/readings": device_readings,
    "GET /v1/readings.csv": readings_csv,
    "PUT /v1/devices/{id}": put_device,
}
