"""Payload validation and outlier flagging (design.md sections 5 and 6.2).

Validation uses the contract file itself. payload.schema.json in this folder is
a copy of docs/payload.schema.json (scripts/deploy.sh refreshes it and a test
fails if the two differ). The small validator below supports exactly the
keywords the contract uses (type, required, properties, items, minLength), so the
Lambda needs no third-party packages. Tests cross-check it against the
jsonschema library.
"""
import json
import re
from pathlib import Path

SCHEMA = json.loads((Path(__file__).parent / "payload.schema.json").read_text())

BLE_TABLE_SIZE = 1000  # entries in the on-device address table (section 4.2); must match firmware config.h

BOOT_VALUES = {"sleep", "power", "brownout", "crash"}  # sys.boot; see the schema description

_SUPPORTED_KEYWORDS = {
    "$schema", "$id", "title", "description", "type", "required", "properties", "items", "minLength",
}


def _type_ok(value, expected):
    if expected == "object":
        return isinstance(value, dict)
    if expected == "string":
        return isinstance(value, str)
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "array":
        return isinstance(value, list)
    if isinstance(value, bool):
        return False
    if expected == "number":
        return isinstance(value, (int, float))
    if expected == "integer":
        return isinstance(value, int) or (isinstance(value, float) and value.is_integer())
    raise ValueError(f"unsupported schema type: {expected}")


def _validate(value, schema, path, errors):
    unknown = set(schema) - _SUPPORTED_KEYWORDS
    if unknown:
        raise ValueError(f"schema uses keywords this validator does not support: {sorted(unknown)}")
    name = path or "payload"
    expected = schema.get("type")
    if expected and not _type_ok(value, expected):
        errors.append(f"{name}: expected {expected}")
        return
    if isinstance(value, str) and len(value) < schema.get("minLength", 0):
        errors.append(f"{name}: must not be empty")
    if isinstance(value, list) and "items" in schema:
        for i, item in enumerate(value):
            _validate(item, schema["items"], f"{name}[{i}]", errors)
    if isinstance(value, dict):
        for key in schema.get("required", []):
            if key not in value:
                errors.append(f"{path + '.' if path else ''}{key}: missing")
        for key, sub in schema.get("properties", {}).items():
            if key in value:
                _validate(value[key], sub, f"{path}.{key}" if path else key, errors)


def validate(payload):
    """Return a list of problems; empty means the payload matches the contract."""
    errors = []
    _validate(payload, SCHEMA, "", errors)
    return errors


_ADDRESS = re.compile(r"(?i)\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b")


def contains_address(value):
    """True if any string or key in the payload looks like a Bluetooth/MAC
    address. Extra fields are allowed by the contract, so this is the server's
    backstop for the rule that addresses never leave the device."""
    if isinstance(value, str):
        return bool(_ADDRESS.search(value))
    if isinstance(value, dict):
        return any(contains_address(k) or contains_address(v) for k, v in value.items())
    if isinstance(value, list):
        return any(contains_address(v) for v in value)
    return False


def flag_outliers(p):
    """Return reasons a schema-valid payload is implausible. It is still stored."""
    flags = []
    ble, sound = p["ble"], p["sound"]
    for key in ("total", "strong", "random_addr"):
        if ble[key] < 0:
            flags.append(f"ble.{key}_negative")
        elif ble[key] > BLE_TABLE_SIZE:
            flags.append(f"ble.{key}_above_table_size")
    for key in ("strong", "random_addr"):
        if ble[key] > ble["total"]:
            flags.append(f"ble.{key}_exceeds_total")
    for key in ("avg_dbfs", "background_dbfs", "peak_dbfs"):
        if sound[key] > 0:
            flags.append(f"sound.{key}_above_0")
    if sound["std_db"] < 0:
        flags.append("sound.std_db_negative")
    if p["seq"] < 0:
        flags.append("seq_negative")
    if p["age_s"] < 0:
        flags.append("age_s_negative")
    if p["interval_s"] <= 0:
        flags.append("interval_s_not_positive")
    flags += _flag_bins(ble)
    if p["sys"]["boot"] not in BOOT_VALUES:
        flags.append("sys.boot_unknown")
    if p["sys"]["dropped"] < 0:
        flags.append("sys.dropped_negative")
    return flags


def _flag_bins(ble):
    edges, counts = ble["rssi_edges"], ble["rssi_counts"]
    flags = []
    if any(a <= b for a, b in zip(edges, edges[1:])):
        flags.append("ble.rssi_edges_not_descending")
    if len(counts) != len(edges) + 1:
        return flags + ["ble.rssi_counts_length"]
    if any(c < 0 for c in counts):
        flags.append("ble.rssi_counts_negative")
    if sum(counts) != ble["total"]:
        flags.append("ble.rssi_counts_sum_not_total")
    if ble["rssi_threshold"] in edges:
        at_or_above = sum(counts[: edges.index(ble["rssi_threshold"]) + 1])
        if at_or_above != ble["strong"]:
            flags.append("ble.strong_disagrees_with_bins")
    return flags
