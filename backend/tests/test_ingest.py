"""POST /v1/readings: auth, validation, flagging, storage, duplicates."""
import base64
import json

from conftest import DEVICE_KEY, make_event

DEVICE = "xiao-a1b2c3"


def stored(call_api, device=DEVICE):
    status, body = call_api("GET /v1/devices/{id}/readings", path_params={"id": device},
                            query={"include_invalid": "true"})
    assert status == 200
    return body["readings"]


def test_good_reading_is_stored_with_server_fields(backend, post_reading, call_api, sample):
    status, body = post_reading(sample)
    assert status == 201
    assert body == {"ts": backend.now, "valid": True, "flags": []}

    [reading] = stored(call_api)
    assert reading["ts"] == backend.now and reading["received_at"] == backend.now
    assert reading["valid"] is True and reading["flags"] == []
    for field, value in sample.items():  # the full payload is stored unchanged
        assert reading[field] == value


def test_wrong_or_missing_key_is_401_and_stores_nothing(post_reading, call_api, sample):
    assert post_reading(sample, key="wrong")[0] == 401
    assert post_reading(sample, key=None)[0] == 401
    assert post_reading(sample, key="")[0] == 401
    assert call_api("GET /v1/devices")[1] == {"devices": []}


def test_unset_server_key_rejects_everything(post_reading, sample, monkeypatch):
    monkeypatch.setenv("DEVICE_API_KEY", "")
    assert post_reading(sample, key="")[0] == 401


def test_bad_payloads_are_400_and_not_stored(post_reading, call_api, sample):
    missing = {k: v for k, v in sample.items() if k != "ble"}
    wrong_type = {**sample, "seq": "12"}
    for bad in (missing, wrong_type, [1, 2], "not json {", "", '{"device_id": NaN}'):
        status, body = post_reading(bad)
        assert status == 400, bad
        assert body["error"] in ("invalid_payload", "invalid_json")
    status, body = post_reading(missing)
    assert "ble: missing" in body["message"]
    assert call_api("GET /v1/devices")[1] == {"devices": []}


def test_oversized_and_unstorable_bodies_are_400(post_reading, sample):
    assert post_reading({**sample, "extra": "x" * 5000})[0] == 400
    assert post_reading({**sample, "seq": 10**60})[0] == 400
    huge_float = json.dumps(sample).replace("-41.2", "1e300")
    assert post_reading(huge_float)[0] == 400


def test_anything_that_looks_like_an_address_is_rejected(post_reading, call_api, sample):
    for bad in (
        {**sample, "debug": "AA:BB:CC:DD:EE:FF"},
        {**sample, "seen": ["aa-bb-cc-dd-ee-ff"]},
        {**sample, "ble": {**sample["ble"], "strongest": {"a1:b2:c3:d4:e5:f6": -40}}},
    ):
        status, body = post_reading(bad)
        assert status == 400 and body["error"] == "address_not_allowed"
    assert call_api("GET /v1/devices")[1] == {"devices": []}


def test_base64_body_is_accepted(backend, sample):
    from ingest import app

    event = make_event("POST /v1/readings", key=DEVICE_KEY)
    event["body"] = base64.b64encode(json.dumps(sample).encode()).decode()
    event["isBase64Encoded"] = True
    assert app.handler(event, None)["statusCode"] == 201


def test_outliers_are_stored_but_flagged(post_reading, call_api, sample):
    sample["ble"]["total"] = -1
    sample["ble"]["strong"] = 1500
    sample["sound"]["peak_dbfs"] = 2.5
    status, body = post_reading(sample)
    assert status == 201 and body["valid"] is False
    assert set(body["flags"]) == {
        "ble.total_negative", "ble.strong_above_table_size", "ble.strong_exceeds_total",
        "ble.random_addr_exceeds_total", "sound.peak_dbfs_above_0",
        "ble.rssi_counts_sum_not_total", "ble.strong_disagrees_with_bins",
    }
    [reading] = stored(call_api)
    assert reading["valid"] is False and reading["ble"]["total"] == -1

    # Hidden from the default time series, as section 7 specifies.
    status, body = call_api("GET /v1/devices/{id}/readings", path_params={"id": DEVICE})
    assert body["readings"] == []


def test_integer_valued_floats_are_stored_as_integers(backend, post_reading, call_api, sample):
    as_floats = json.dumps(sample).replace('"seq": 1234', '"seq": 1234.0').replace('"age_s": 0', '"age_s": 0.0')
    assert '1234.0' in as_floats and '"age_s": 0.0' in as_floats
    status, body = post_reading(as_floats)
    assert status == 201 and body["ts"] == backend.now
    [reading] = stored(call_api)
    assert reading["seq"] == 1234 and isinstance(reading["seq"], int)
    assert post_reading(sample)[0] == 200  # and it dedupes against the integer form


def test_age_s_moves_ts_back(backend, post_reading, sample):
    sample["age_s"] = 600
    status, body = post_reading(sample)
    assert status == 201 and body["ts"] == backend.now - 600_000


def test_extra_fields_are_kept(post_reading, call_api, sample):
    sample["sys"]["free_heap"] = 123456
    assert post_reading(sample)[0] == 201
    assert stored(call_api)[0]["sys"]["free_heap"] == 123456


# --- duplicates -------------------------------------------------------------

def test_retry_after_lost_response_is_ignored(backend, post_reading, call_api, sample):
    """The device never saw the 201, so it resends on the next wake with age_s."""
    status, first = post_reading(sample)
    assert status == 201

    backend.advance(305)
    retry = {**sample, "age_s": 303, "sys": {**sample["sys"], "upload_failures": 1}}
    status, body = post_reading(retry)
    assert status == 200
    assert body == {"ts": first["ts"], "duplicate": True}
    assert len(stored(call_api)) == 1


def test_immediate_identical_retry_is_ignored(post_reading, call_api, sample):
    assert post_reading(sample)[0] == 201
    assert post_reading(sample)[0] == 200
    assert len(stored(call_api)) == 1


def test_seq_reuse_after_reset_is_a_new_reading(backend, post_reading, call_api, sample):
    """seq lives in RTC memory and restarts after power loss or a reflash."""
    assert post_reading(sample)[0] == 201
    backend.advance(3600)
    assert post_reading(sample)[0] == 201
    assert len(stored(call_api)) == 2


def test_seq_reuse_soon_after_reset_is_a_new_reading(backend, post_reading, call_api, sample):
    """A board unplugged right after a reading restarts at the same seq inside
    the duplicate window. Its measurements differ, so it is kept."""
    assert post_reading(sample)[0] == 201
    backend.advance(40)
    restarted = {**sample, "ble": {**sample["ble"], "total": 43, "random_addr": 36},
                 "sys": {**sample["sys"], "boot": "power"}}
    restarted["ble"]["rssi_counts"] = sample["ble"]["rssi_counts"][:-1] + [3]
    status, body = post_reading(restarted)
    assert status == 201 and body["valid"] is True
    assert len(stored(call_api)) == 2


def test_same_seq_on_another_device_is_not_a_duplicate(post_reading, call_api, sample):
    assert post_reading(sample)[0] == 201
    assert post_reading({**sample, "device_id": "xiao-ffffff"})[0] == 201
    assert len(stored(call_api, "xiao-ffffff")) == 1


def test_two_readings_in_the_same_millisecond_are_both_kept(backend, post_reading, call_api, sample):
    assert post_reading(sample)[0] == 201
    status, body = post_reading({**sample, "seq": sample["seq"] + 1})
    assert status == 201 and body["ts"] == backend.now + 1
    assert len(stored(call_api)) == 2


# --- devices row ------------------------------------------------------------

def test_first_upload_creates_device_row_with_blank_location(backend, post_reading, call_api, sample):
    post_reading(sample)
    [device] = call_api("GET /v1/devices")[1]["devices"]
    assert device["device_id"] == DEVICE
    assert device["location"] is None and device["lat"] is None
    assert device["last_seen"] == backend.now and device["stale"] is False
    assert device["latest"]["ble"]["total"] == 42
    assert device["latest"]["sound"]["avg_dbfs"] == -41.2


def test_late_buffered_reading_does_not_replace_latest(backend, post_reading, call_api, sample):
    post_reading({**sample, "seq": 11})
    backend.advance(10)
    post_reading({**sample, "seq": 10, "age_s": 300})  # older reading, sent after the fresh one
    [device] = call_api("GET /v1/devices")[1]["devices"]
    assert device["latest"]["seq"] == 11
    assert device["last_seen"] == backend.now
