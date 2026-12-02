"""Hourly: recompute every spot's busyness calibration (design.md section 6.4)."""
from common import calibration, http, store

HISTORY_DAYS = 14
MAX_READINGS = 20_000  # 14 days at a 2 minute interval is about 10,000


def handler(event, context):
    now, failed, summary = http.now_ms(), [], {}
    for row in store.list_devices():
        device_id = row["device_id"]
        try:
            readings, _ = store.query_readings(
                device_id, ts_from=now - HISTORY_DAYS * 86_400_000, limit=MAX_READINGS)
            if not readings:
                continue  # keep the last calibration of a spot that has gone quiet
            result = calibration.calibrate(
                readings, row.get("max_people"), row.get("exclude") or [], row.get("calibration"),
                row.get("max_percent"))
            store.set_calibration(device_id, {**result, "updated_at": now})
            summary[device_id] = result["status"]
        except Exception as exc:  # one bad spot must not stop the others
            failed.append(device_id)
            print(f"calibration failed for {device_id}: {exc!r}")
    print(summary)
    if failed:
        raise RuntimeError(f"calibration failed for {', '.join(failed)}")
    return summary
