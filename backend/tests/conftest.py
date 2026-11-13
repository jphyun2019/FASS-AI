"""Shared fixtures: a mocked DynamoDB with both tables, and HTTP API event builders."""
import copy
import json
import os
from pathlib import Path

import boto3
import pytest
from moto import mock_aws

DOCS = Path(__file__).resolve().parents[2] / "docs"
DEVICE_KEY = "test-device-key-0123456789"
ADMIN_KEY = "test-admin-key-0123456789"


@pytest.fixture
def sample():
    return json.loads((DOCS / "sample_payload.json").read_text())


@pytest.fixture
def backend(monkeypatch):
    """Mocked AWS with empty tables. Yields a clock whose .now (ms) tests can move."""
    for name, value in {
        "AWS_ACCESS_KEY_ID": "testing", "AWS_SECRET_ACCESS_KEY": "testing",
        "AWS_SESSION_TOKEN": "testing", "AWS_DEFAULT_REGION": "us-east-1",
        "READINGS_TABLE": "readings", "DEVICES_TABLE": "devices",
        "DEVICE_API_KEY": DEVICE_KEY, "ADMIN_API_KEY": ADMIN_KEY,
    }.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("AWS_PROFILE", raising=False)

    with mock_aws():
        from common import http, store

        db = boto3.resource("dynamodb")
        db.create_table(
            TableName="readings", BillingMode="PAY_PER_REQUEST",
            AttributeDefinitions=[{"AttributeName": "device_id", "AttributeType": "S"},
                                  {"AttributeName": "ts", "AttributeType": "N"}],
            KeySchema=[{"AttributeName": "device_id", "KeyType": "HASH"},
                       {"AttributeName": "ts", "KeyType": "RANGE"}],
        )
        db.create_table(
            TableName="devices", BillingMode="PAY_PER_REQUEST",
            AttributeDefinitions=[{"AttributeName": "device_id", "AttributeType": "S"}],
            KeySchema=[{"AttributeName": "device_id", "KeyType": "HASH"}],
        )
        monkeypatch.setattr(store, "_resource", db)

        class Clock:
            now = 1_800_000_000_000

            def advance(self, seconds):
                self.now += int(seconds * 1000)

        clock = Clock()
        monkeypatch.setattr(http, "now_ms", lambda: clock.now)
        yield clock


def make_event(route_key, body=None, key=None, path_params=None, query=None):
    headers = {"content-type": "application/json"}
    if key is not None:
        headers["x-api-key"] = key
    event = {"version": "2.0", "routeKey": route_key, "headers": headers, "isBase64Encoded": False}
    if body is not None:
        event["body"] = body if isinstance(body, str) else json.dumps(body)
    if path_params:
        event["pathParameters"] = path_params
    if query:
        event["queryStringParameters"] = query
    return event


@pytest.fixture
def post_reading(backend):
    from ingest import app

    def post(payload, key=DEVICE_KEY):
        result = app.handler(make_event("POST /v1/readings", body=copy.deepcopy(payload), key=key), None)
        return result["statusCode"], json.loads(result["body"])

    return post


@pytest.fixture
def call_api(backend):
    from api import app

    def call(route_key, **kwargs):
        result = app.handler(make_event(route_key, **kwargs), None)
        body = result["body"]
        if result["headers"]["content-type"].startswith("application/json"):
            body = json.loads(body)
        call.last_headers = result["headers"]
        return result["statusCode"], body

    return call
