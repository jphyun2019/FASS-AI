"""common/schema.py: the Lambda's validator must agree with the contract, and
the simulator must speak the contract."""
import copy
import importlib.util
import json
import random
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

from common import schema

ROOT = Path(__file__).resolve().parents[2]


def test_lambda_schema_copy_matches_the_contract():
    packaged = ROOT / "backend/src/common/payload.schema.json"
    assert packaged.read_text() == (ROOT / "docs/payload.schema.json").read_text(), (
        "run: cp docs/payload.schema.json backend/src/common/payload.schema.json"
    )


def _mutations(sample):
    """Payload variants: each field removed, and each field set to awkward values."""
    yield copy.deepcopy(sample)
    for bad in (None, [], "x", 1, 1.5, 2.0, True, {}, ""):
        yield bad
    for section in (None, "ble", "sound", "sys"):
        target = sample if section is None else sample[section]
        for key in target:
            removed = copy.deepcopy(sample)
            del (removed if section is None else removed[section])[key]
            yield removed
            for value in (None, "x", "", 7, -7, 7.0, 7.5, True, False, [], [7, -7], [7.0], [7.5], ["x"], [None], {}):
                changed = copy.deepcopy(sample)
                (changed if section is None else changed[section])[key] = value
                yield changed


def test_validator_agrees_with_jsonschema(sample):
    reference = Draft202012Validator(schema.SCHEMA)
    checked = 0
    for payload in _mutations(sample):
        expected_ok = reference.is_valid(payload)
        problems = schema.validate(payload)
        assert (problems == []) == expected_ok, f"disagreement on {json.dumps(payload)}: {problems}"
        checked += 1
    assert checked > 200


def test_validator_refuses_schema_keywords_it_does_not_implement(sample, monkeypatch):
    """If the contract grows a keyword (say `minimum`), fail loudly, not silently pass."""
    changed = copy.deepcopy(schema.SCHEMA)
    changed["properties"]["seq"]["minimum"] = 0
    monkeypatch.setattr(schema, "SCHEMA", changed)
    with pytest.raises(ValueError):
        schema.validate(sample)


def test_flag_outliers(sample):
    assert schema.flag_outliers(sample) == []
    sample["ble"]["total"] = 1000
    sample["ble"]["strong"] = 1000
    sample["ble"]["rssi_counts"] = [1000] + [0] * 13
    sample["sound"]["peak_dbfs"] = 0
    assert schema.flag_outliers(sample) == []  # boundaries are plausible
    sample["ble"]["total"] = 1001
    sample["ble"]["rssi_counts"][0] = 1001
    sample["ble"]["strong"] = 1001
    sample["sound"]["std_db"] = -0.1
    sample["age_s"] = -5
    sample["interval_s"] = 0
    assert set(schema.flag_outliers(sample)) == {
        "ble.total_above_table_size", "ble.strong_above_table_size", "sound.std_db_negative",
        "age_s_negative", "interval_s_not_positive",
    }


@pytest.mark.parametrize(
    "change, flag",
    [
        (lambda b: b.update(rssi_counts=b["rssi_counts"][:-1]), "ble.rssi_counts_length"),
        (lambda b: b.update(rssi_counts=[-1, 1] + b["rssi_counts"][2:]), "ble.rssi_counts_negative"),
        (lambda b: b["rssi_counts"].__setitem__(13, 3), "ble.rssi_counts_sum_not_total"),
        (lambda b: b.update(rssi_edges=b["rssi_edges"][::-1]), "ble.rssi_edges_not_descending"),
        (lambda b: b.update(strong=12, total=42), "ble.strong_disagrees_with_bins"),
    ],
    ids=["length", "negative", "sum", "order", "strong"],
)
def test_bin_flags(sample, change, flag):
    change(sample["ble"])
    assert flag in schema.flag_outliers(sample)


def test_moving_a_device_between_bins_keeps_the_reading_valid(sample):
    counts = sample["ble"]["rssi_counts"]
    counts[13] -= 1  # the weakest bin gives one device
    counts[7] += 1   # to just below the threshold
    assert schema.flag_outliers(sample) == []


def test_threshold_off_the_bin_edges_skips_the_strong_cross_check(sample):
    sample["ble"]["rssi_threshold"] = -72
    assert schema.flag_outliers(sample) == []


@pytest.mark.parametrize("boot", sorted(schema.BOOT_VALUES))
def test_known_boot_values_are_plausible(sample, boot):
    sample["sys"]["boot"] = boot
    assert schema.flag_outliers(sample) == []


def test_unknown_boot_and_negative_dropped_are_flagged(sample):
    sample["sys"]["boot"] = "reboot"
    sample["sys"]["dropped"] = -1
    assert {"sys.boot_unknown", "sys.dropped_negative"} <= set(schema.flag_outliers(sample))


def _load_simulator():
    spec = importlib.util.spec_from_file_location("simulate_devices", ROOT / "backend/scripts/simulate_devices.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_simulator_payloads_match_the_contract_and_are_plausible():
    sim = _load_simulator()
    rng = random.Random(1)
    ids = sim.device_ids(5)
    assert len(set(ids)) == 5
    for step in range(200):
        for device_id in ids:
            payload = sim.make_payload(device_id, step, 300, now=1_800_000_000 + step * 300, rng=rng)
            assert schema.validate(payload) == []
            assert schema.flag_outliers(payload) == [], payload
