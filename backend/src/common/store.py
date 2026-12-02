"""DynamoDB access for the readings and devices tables (design.md section 6.1)."""
import json
import os
from decimal import Decimal

import boto3
from boto3.dynamodb.conditions import Attr, Key
from botocore.exceptions import ClientError

# A retry of a reading the server already stored arrives with the same seq and
# an age_s that puts its ts within a few seconds of the original, and carries
# the same ble and sound values. A seq that restarted after a power loss or
# reflash usually lands outside this window; if it lands inside, its
# measurements differ, so it is still kept as a new reading.
DUPLICATE_WINDOW_MS = 120_000

_resource = None


def _tables():
    global _resource
    if _resource is None:
        _resource = boto3.resource("dynamodb")
    return (
        _resource.Table(os.environ["READINGS_TABLE"]),
        _resource.Table(os.environ["DEVICES_TABLE"]),
    )


def to_dynamo(obj):
    """Floats become Decimals, which is what DynamoDB stores."""
    return json.loads(json.dumps(obj), parse_float=Decimal)


def from_dynamo(obj):
    if isinstance(obj, dict):
        return {k: from_dynamo(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [from_dynamo(v) for v in obj]
    if isinstance(obj, Decimal):
        return int(obj) if obj == obj.to_integral_value() else float(obj)
    return obj


def find_duplicate(payload, ts):
    """Return the ts of an already stored copy of this reading, else None: same
    device and seq, ts within the window, and identical ble and sound values."""
    readings, _ = _tables()
    result = readings.query(
        KeyConditionExpression=Key("device_id").eq(payload["device_id"])
        & Key("ts").between(ts - DUPLICATE_WINDOW_MS, ts + DUPLICATE_WINDOW_MS),
        FilterExpression=Attr("seq").eq(payload["seq"]),
        ConsistentRead=True,
    )
    for item in result.get("Items", []):
        stored = from_dynamo(item)
        if stored.get("ble") == payload["ble"] and stored.get("sound") == payload["sound"]:
            return int(item["ts"])
    return None


def put_reading(reading):
    """Store a reading and return its ts. If another reading already has this
    exact millisecond, move forward 1 ms rather than overwrite it."""
    readings, _ = _tables()
    item = to_dynamo(reading)
    for _ in range(10):
        try:
            readings.put_item(Item=item, ConditionExpression="attribute_not_exists(device_id)")
            return int(item["ts"])
        except ClientError as exc:
            if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
            item["ts"] += 1
    raise RuntimeError("could not find a free timestamp for the reading")


def touch_device(reading):
    """Update the device row on every upload; creates it on first contact.
    `latest` only moves forward in time, so a buffered old reading that arrives
    late does not replace a newer one."""
    _, devices = _tables()
    item = to_dynamo(reading)
    key = {"device_id": item["device_id"]}
    try:
        devices.update_item(
            Key=key,
            UpdateExpression="SET #seen = :seen, #interval = :interval, #latest = :latest, #latest_ts = :ts",
            ConditionExpression="attribute_not_exists(#latest_ts) OR #latest_ts <= :ts",
            ExpressionAttributeNames={
                "#seen": "last_seen", "#interval": "interval_s",
                "#latest": "latest", "#latest_ts": "latest_ts",
            },
            ExpressionAttributeValues={
                ":seen": item["received_at"], ":interval": item["interval_s"],
                ":latest": item, ":ts": item["ts"],
            },
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        devices.update_item(
            Key=key,
            UpdateExpression="SET #seen = :seen",
            ExpressionAttributeNames={"#seen": "last_seen"},
            ExpressionAttributeValues={":seen": item["received_at"]},
        )


def list_devices():
    _, devices = _tables()
    items, kwargs = [], {}
    while True:
        page = devices.scan(**kwargs)
        items.extend(page.get("Items", []))
        if "LastEvaluatedKey" not in page:
            break
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    return sorted((from_dynamo(i) for i in items), key=lambda d: d["device_id"])


def get_device(device_id):
    _, devices = _tables()
    item = devices.get_item(Key={"device_id": device_id}).get("Item")
    return from_dynamo(item) if item else None


def update_device_meta(device_id, fields):
    """Set metadata fields on an existing device. Returns the row, or None if unknown."""
    _, devices = _tables()
    names = {f"#f{i}": name for i, name in enumerate(fields)}
    values = {f":v{i}": to_dynamo(value) for i, value in enumerate(fields.values())}
    try:
        result = devices.update_item(
            Key={"device_id": device_id},
            UpdateExpression="SET " + ", ".join(f"#f{i} = :v{i}" for i in range(len(fields))),
            ConditionExpression="attribute_exists(device_id)",
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values,
            ReturnValues="ALL_NEW",
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return None
        raise
    return from_dynamo(result["Attributes"])


def set_calibration(device_id, calibration):
    """Store a computed calibration without touching the row's other fields."""
    _, devices = _tables()
    devices.update_item(
        Key={"device_id": device_id},
        UpdateExpression="SET #c = :c",
        ConditionExpression="attribute_exists(device_id)",
        ExpressionAttributeNames={"#c": "calibration"},
        ExpressionAttributeValues={":c": to_dynamo(calibration)},
    )


def query_readings(device_id, ts_from=None, ts_to=None, limit=500, include_invalid=False):
    """Return (readings oldest first, truncated). If more than `limit` match,
    the most recent `limit` are returned and truncated is True."""
    readings, _ = _tables()
    condition = Key("device_id").eq(device_id)
    if ts_from is not None and ts_to is not None:
        condition &= Key("ts").between(ts_from, ts_to)
    elif ts_from is not None:
        condition &= Key("ts").gte(ts_from)
    elif ts_to is not None:
        condition &= Key("ts").lte(ts_to)
    kwargs = {"KeyConditionExpression": condition, "ScanIndexForward": False}
    if not include_invalid:
        kwargs["FilterExpression"] = Attr("valid").eq(True)
    items = []
    while len(items) <= limit:
        page = readings.query(**kwargs)
        items.extend(page.get("Items", []))
        if "LastEvaluatedKey" not in page:
            break
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    return [from_dynamo(i) for i in reversed(items[:limit])], len(items) > limit
