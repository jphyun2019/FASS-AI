"""Step 1 check: docs/sample_payload.json validates against docs/payload.schema.json.

The extra cases pin down what the schema is for: presence and types only.
Range problems must pass the schema so the ingest Lambda can store them with
valid=false (design.md section 6.2) instead of rejecting them with a 400.
"""
import copy
import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

DOCS = Path(__file__).resolve().parents[2] / "docs"


@pytest.fixture(scope="module")
def validator():
    schema = json.loads((DOCS / "payload.schema.json").read_text())
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema)


@pytest.fixture
def sample():
    return json.loads((DOCS / "sample_payload.json").read_text())


def errors(validator, payload):
    return list(validator.iter_errors(payload))


def test_sample_payload_is_valid(validator, sample):
    assert errors(validator, sample) == []


def test_sample_has_exactly_the_contract_fields(sample):
    """Guards against a field being renamed or dropped from the sample (section 5)."""
    assert set(sample) == {"device_id", "fw", "seq", "age_s", "interval_s", "ble", "sound", "sys"}
    assert set(sample["ble"]) == {
        "scan_ms", "total", "strong", "random_addr", "rssi_threshold", "overflow", "rssi_edges", "rssi_counts",
    }
    assert set(sample["sound"]) == {"sample_ms", "avg_dbfs", "background_dbfs", "peak_dbfs", "std_db"}
    assert set(sample["sys"]) == {"wifi_rssi", "awake_ms", "upload_failures", "boot", "dropped"}


def _leaf_paths(obj, prefix=()):
    for key, value in obj.items():
        if isinstance(value, dict):
            yield prefix + (key,)
            yield from _leaf_paths(value, prefix + (key,))
        else:
            yield prefix + (key,)


SAMPLE_PATHS = list(_leaf_paths(json.loads((DOCS / "sample_payload.json").read_text())))


@pytest.mark.parametrize("path", SAMPLE_PATHS, ids=[".".join(p) for p in SAMPLE_PATHS])
def test_every_field_is_required(validator, sample, path):
    payload = copy.deepcopy(sample)
    parent = payload
    for key in path[:-1]:
        parent = parent[key]
    del parent[path[-1]]
    assert errors(validator, payload), f"removing {'.'.join(path)} should fail validation"


@pytest.mark.parametrize(
    "path, bad_value",
    [
        (("device_id",), 123),
        (("device_id",), ""),
        (("seq",), "1234"),
        (("seq",), 1.5),
        (("age_s",), None),
        (("ble",), []),
        (("ble", "total"), "42"),
        (("ble", "total"), 42.5),
        (("ble", "total"), True),
        (("ble", "overflow"), 0),
        (("ble", "overflow"), "false"),
        (("sound", "avg_dbfs"), "-41.2"),
        (("sound", "std_db"), None),
        (("sys", "wifi_rssi"), "-61"),
        (("ble", "rssi_counts"), {"0": 1}),
        (("ble", "rssi_counts"), [1, 2.5]),
        (("ble", "rssi_edges"), ["-40"]),
        (("sys", "boot"), 1),
        (("sys", "dropped"), "0"),
    ],
)
def test_wrong_types_are_rejected(validator, sample, path, bad_value):
    payload = copy.deepcopy(sample)
    parent = payload
    for key in path[:-1]:
        parent = parent[key]
    parent[path[-1]] = bad_value
    assert errors(validator, payload)


@pytest.mark.parametrize(
    "path, odd_value",
    [
        (("ble", "total"), -1),        # negative count
        (("ble", "total"), 9999),      # above the 1000-entry table
        (("sound", "peak_dbfs"), 3.0), # above 0 dBFS
        (("sound", "avg_dbfs"), -41),  # integer where a float is usual
        (("ble", "rssi_counts"), [-1]),  # wrong length and negative
        (("sys", "boot"), "reboot"),     # not a known value
    ],
)
def test_implausible_values_pass_schema_for_flagging(validator, sample, path, odd_value):
    """Section 6.2: these are stored with valid=false by ingest, not rejected."""
    payload = copy.deepcopy(sample)
    payload[path[0]][path[1]] = odd_value
    assert errors(validator, payload) == []


def test_additional_fields_are_allowed(validator, sample):
    """Section 5: new fields may be added."""
    payload = copy.deepcopy(sample)
    payload["new_field"] = 1
    payload["sys"]["free_heap"] = 123456
    assert errors(validator, payload) == []
