#!/usr/bin/env python3
"""Post fake readings for several devices, in the real payload format.

  export DEVICE_API_KEY=...
  python3 backend/scripts/simulate_devices.py --url https://xxxx.execute-api.us-east-1.amazonaws.com --interval 10

Uses only the standard library. Stop with Ctrl-C.
"""
import argparse
import json
import math
import os
import random
import sys
import time
import urllib.error
import urllib.request

FW = "sim-0.2.0"
RSSI_EDGES = list(range(-40, -101, -5))  # same bins as firmware 0.2.0
THRESHOLD = -70


def device_ids(count):
    return [f"xiao-5100{i:02x}" for i in range(1, count + 1)]


def make_payload(device_id, seq, interval_s, now=None, rng=random):
    """One fake reading. Busyness follows a slow wave so charts move."""
    now = time.time() if now is None else now
    index = int(device_id[-2:], 16)
    wave = 0.5 + 0.5 * math.sin(now / 600.0 + index)        # 0..1, roughly a 1 hour cycle
    busy = min(1.0, max(0.0, wave * (0.5 + 0.1 * index) + rng.gauss(0, 0.05)))

    total = int(5 + busy * 80 + rng.uniform(0, 5))
    counts = _bins(total, int(total * rng.uniform(0.2, 0.4)), rng)
    strong = sum(counts[: RSSI_EDGES.index(THRESHOLD) + 1])
    random_addr = int(total * rng.uniform(0.7, 0.9))
    background = -60 + busy * 20 + rng.gauss(0, 1)
    avg = background + 4 + busy * 4
    return {
        "device_id": device_id,
        "fw": FW,
        "seq": seq,
        "age_s": 0,
        "interval_s": interval_s,
        "ble": {
            "scan_ms": 10000,
            "total": total,
            "strong": strong,
            "random_addr": random_addr,
            "rssi_threshold": THRESHOLD,
            "overflow": False,
            "rssi_edges": RSSI_EDGES,
            "rssi_counts": counts,
        },
        "sound": {
            "sample_ms": 10000,
            "avg_dbfs": round(avg, 1),
            "background_dbfs": round(background, 1),
            "peak_dbfs": round(min(-1.0, avg + 10 + rng.uniform(0, 10)), 1),
            "std_db": round(2 + busy * 4 + rng.uniform(0, 1), 1),
        },
        "sys": {
            "wifi_rssi": int(-55 - 3 * index + rng.gauss(0, 2)),
            "awake_ms": int(14000 + rng.uniform(0, 2000)),
            "upload_failures": 0,
            "boot": "sleep",
            "dropped": 0,
        },
    }


def _bins(total, strong, rng):
    """Spread total devices over the signal bins: `strong` of them at or above
    THRESHOLD, the rest below, weighted toward the weak end like real scans."""
    cut = RSSI_EDGES.index(THRESHOLD) + 1
    counts = [0] * (len(RSSI_EDGES) + 1)
    for _ in range(strong):
        counts[rng.choices(range(cut), weights=range(1, cut + 1))[0]] += 1
    weak = range(cut, len(counts))
    for _ in range(total - strong):
        counts[rng.choices(weak, weights=range(1, len(weak) + 1))[0]] += 1
    return counts


def post(url, key, payload):
    request = urllib.request.Request(
        url.rstrip("/") + "/v1/readings",
        data=json.dumps(payload).encode(),
        headers={"content-type": "application/json", "x-api-key": key},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode()
    except urllib.error.URLError as exc:
        return None, str(exc.reason)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--url", default=os.environ.get("API_URL"), help="API base URL (or env API_URL)")
    parser.add_argument("--devices", type=int, default=5)
    parser.add_argument("--interval", type=int, default=300, help="seconds between rounds (default 300)")
    parser.add_argument("--rounds", type=int, default=0, help="stop after this many rounds (0 = run forever)")
    args = parser.parse_args()
    key = os.environ.get("DEVICE_API_KEY")
    if not args.url or not key:
        sys.exit("need --url (or API_URL) and the DEVICE_API_KEY environment variable")

    # Start seq from the clock so restarting the simulator never reuses a number.
    seq = int(time.time()) // max(args.interval, 1)
    done = 0
    while True:
        for device_id in device_ids(args.devices):
            status, body = post(args.url, key, make_payload(device_id, seq, args.interval))
            print(f"{time.strftime('%H:%M:%S')} {device_id} seq={seq} -> {status} {body}")
        seq += 1
        done += 1
        if args.rounds and done >= args.rounds:
            break
        time.sleep(args.interval)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
