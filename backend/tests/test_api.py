"""Read endpoints and PUT /v1/devices/{id}."""
import csv
import io

from conftest import ADMIN_KEY, DEVICE_KEY

DEVICE = "xiao-a1b2c3"
READINGS = "GET /v1/devices/{id}/readings"
PUT = "PUT /v1/devices/{id}"


def seed(backend, post_reading, sample, count, device=DEVICE, step_s=300):
    """Post `count` readings one interval apart; returns their ts values."""
    out = []
    for i in range(count):
        status, body = post_reading({**sample, "device_id": device, "seq": i})
        assert status == 201
        out.append(body["ts"])
        backend.advance(step_s)
    return out


def test_health(call_api):
    status, body = call_api("GET /v1/health")
    assert status == 200 and body["ok"] is True and "version" in body


def test_unknown_route_is_404(call_api):
    status, body = call_api("GET /v1/nope")
    assert status == 404 and body["error"] == "not_found"


def test_devices_stale_after_two_intervals(backend, post_reading, call_api, sample):
    post_reading(sample)  # interval_s = 300
    backend.advance(599)
    assert call_api("GET /v1/devices")[1]["devices"][0]["stale"] is False
    backend.advance(2)
    assert call_api("GET /v1/devices")[1]["devices"][0]["stale"] is True


def test_readings_are_oldest_first(backend, post_reading, call_api, sample):
    ts = seed(backend, post_reading, sample, 5)
    status, body = call_api(READINGS, path_params={"id": DEVICE})
    assert status == 200 and body["count"] == 5
    assert [r["ts"] for r in body["readings"]] == ts


def test_readings_from_to_and_limit(backend, post_reading, call_api, sample):
    ts = seed(backend, post_reading, sample, 6)
    _, body = call_api(READINGS, path_params={"id": DEVICE}, query={"from": str(ts[1]), "to": str(ts[4])})
    assert [r["ts"] for r in body["readings"]] == ts[1:5]
    _, body = call_api(READINGS, path_params={"id": DEVICE}, query={"from": str(ts[3])})
    assert [r["ts"] for r in body["readings"]] == ts[3:]
    # A limit keeps the most recent readings.
    _, body = call_api(READINGS, path_params={"id": DEVICE}, query={"limit": "2"})
    assert [r["ts"] for r in body["readings"]] == ts[-2:]
    assert body["truncated"] is True
    _, body = call_api(READINGS, path_params={"id": DEVICE}, query={"limit": "6"})
    assert body["count"] == 6 and body["truncated"] is False


def test_limit_counts_only_valid_readings_when_invalid_are_hidden(backend, post_reading, call_api, sample):
    good = seed(backend, post_reading, sample, 2)
    bad = {**sample, "seq": 99, "ble": {**sample["ble"], "total": -5}}
    assert post_reading(bad)[1]["valid"] is False
    _, body = call_api(READINGS, path_params={"id": DEVICE}, query={"limit": "2"})
    assert [r["ts"] for r in body["readings"]] == good
    _, body = call_api(READINGS, path_params={"id": DEVICE}, query={"include_invalid": "true"})
    assert body["count"] == 3


def test_readings_bad_query_and_unknown_device(backend, post_reading, call_api, sample):
    post_reading(sample)
    for query in ({"from": "yesterday"}, {"limit": "0"}, {"limit": "999999"}):
        status, body = call_api(READINGS, path_params={"id": DEVICE}, query=query)
        assert status == 400 and body["error"] == "invalid_request"
    status, body = call_api(READINGS, path_params={"id": "xiao-000000"})
    assert status == 404 and body["error"] == "not_found"


def test_csv_all_devices_and_one_device(backend, post_reading, call_api, sample):
    seed(backend, post_reading, sample, 3)
    seed(backend, post_reading, sample, 2, device="xiao-ffffff")

    status, text = call_api("GET /v1/readings.csv")
    rows = list(csv.DictReader(io.StringIO(text)))
    assert status == 200 and len(rows) == 5
    first = rows[0]
    assert first["device_id"] == DEVICE and first["ble.total"] == "42"
    assert first["sound.avg_dbfs"] == "-41.2" and first["ble.overflow"] == "false"
    assert first["valid"] == "true" and first["time_utc"].endswith("Z")
    assert first["imputed"] == "false"

    status, text = call_api("GET /v1/readings.csv", query={"device_id": "xiao-ffffff"})
    assert len(list(csv.DictReader(io.StringIO(text)))) == 2
    assert call_api("GET /v1/readings.csv", query={"device_id": "nope"})[0] == 404


def test_csv_has_bins_boot_and_dropped(backend, post_reading, call_api, sample):
    post_reading(sample)
    status, text = call_api("GET /v1/readings.csv")
    [row] = list(csv.DictReader(io.StringIO(text)))
    assert row["ble.rssi_edges"] == ";".join(str(e) for e in sample["ble"]["rssi_edges"])
    assert [int(c) for c in row["ble.rssi_counts"].split(";")] == sample["ble"]["rssi_counts"]
    assert row["sys.boot"] == "sleep" and row["sys.dropped"] == "0"


def test_csv_is_not_cut_at_the_json_default_and_signals_truncation(backend, post_reading, call_api, sample):
    seed(backend, post_reading, sample, 510, step_s=1000)  # more than the JSON default of 500
    status, text = call_api("GET /v1/readings.csv")
    assert len(text.splitlines()) == 511  # header + every row
    assert call_api.last_headers["x-truncated"] == "false"

    status, text = call_api("GET /v1/readings.csv", query={"limit": "100"})
    rows = list(csv.DictReader(io.StringIO(text)))
    assert len(rows) == 100 and rows[-1]["seq"] == "509"  # the most recent are kept
    assert call_api.last_headers["x-truncated"] == "true"


def test_put_device_sets_metadata(backend, post_reading, call_api, sample):
    post_reading(sample)
    meta = {"location": "Perkins 1st floor", "building": "Perkins", "lat": 36.0024, "lon": -78.9385}
    status, body = call_api(PUT, path_params={"id": DEVICE}, body=meta, key=ADMIN_KEY)
    assert status == 200 and body["location"] == "Perkins 1st floor" and body["lat"] == 36.0024

    [device] = call_api("GET /v1/devices")[1]["devices"]
    assert device["location"] == "Perkins 1st floor" and device["lon"] == -78.9385
    assert device["latest"]["seq"] == sample["seq"]  # the edit did not disturb the reading

    # A later upload keeps the location.
    backend.advance(300)
    post_reading({**sample, "seq": sample["seq"] + 1})
    assert call_api("GET /v1/devices")[1]["devices"][0]["location"] == "Perkins 1st floor"


def test_put_device_requires_admin_key(backend, post_reading, call_api, sample):
    post_reading(sample)
    for key in (None, "wrong", DEVICE_KEY):
        status, _ = call_api(PUT, path_params={"id": DEVICE}, body={"location": "x"}, key=key)
        assert status == 401
    assert call_api("GET /v1/devices")[1]["devices"][0]["location"] is None


def test_put_device_rejects_bad_bodies(backend, post_reading, call_api, sample):
    post_reading(sample)
    for body in ({}, {"lat": 200}, {"lat": "36"}, {"location": 5}, {"last_seen": 1}, "not json", [1]):
        status, result = call_api(PUT, path_params={"id": DEVICE}, body=body, key=ADMIN_KEY)
        assert status == 400, body


def test_put_unknown_device_is_404_and_creates_nothing(call_api):
    status, _ = call_api(PUT, path_params={"id": "xiao-000000"}, body={"location": "x"}, key=ADMIN_KEY)
    assert status == 404
    assert call_api("GET /v1/devices")[1] == {"devices": []}
