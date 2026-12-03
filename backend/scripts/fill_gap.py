"""Fill a stretch with no readings (a flat battery overnight) with estimated
readings, marked `imputed: true` and flagged "imputed" so the site, the CSV
and calibration can tell them from real ones. Calibration ignores them.

How a missing reading at time t is estimated:
  1. The same spot a day away: the median of its real readings within 10
     minutes of t - 24 h and of t + 24 h (whichever exist), per signal bin and
     per sound value. The median drops one-off spikes; excluded times (the
     spot's `exclude`) and other estimates are skipped.
  2. Only the part above the spot's night baseline is scaled, so the estimate
     meets the real readings at both ends of the gap: the scale runs from
     (real / reference) at the start to the same ratio at the end, measured
     the way busyness is (devices weighted by the spot's cutoff).
  3. Where neither day has anything usable, the estimate runs from the last
     value to the next one along the shape the other spots' real readings took
     over those same hours (or a day away; a straight line if none can say).

A gap is time with no stored reading of any kind: readings a board sent while
browning out are kept as they are, though only clean ones feed the estimates.

Usage:
  fill_gap.py FROM TO [--device ID ...] [--out FILE]      dry run: estimate, summarize, save
  fill_gap.py FROM TO --write [--device ID ...]            store the estimates
  fill_gap.py FROM TO --remove [--device ID ...]           delete imputed readings in the window
FROM and TO are local times, e.g. 2026-12-02T18:00. A gap is filled if it
overlaps the window; real readings are never overwritten.
"""
import argparse
import json
import statistics
import sys
import time
import urllib.request
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "common"))
import calibration as C  # noqa: E402

API = "https://ahkyaf9fl7.execute-api.us-east-1.amazonaws.com"
STACK, REGION = "fass-ai", "us-east-1"
DAY_MS = 24 * 3_600_000
REF_HALF_WINDOW_MS = 10 * 60_000
MIN_REF_READINGS = 3
MIN_GAP_MS = 10 * 60_000
ANCHOR_READINGS = 5
SCALE_LIMITS = (0.5, 2.0)
SOUND_SHIFT_LIMIT_DB = 6.0
SOUND_KEYS = ("avg_dbfs", "background_dbfs", "peak_dbfs", "std_db")


def get(path):
    with urllib.request.urlopen(API + path) as response:
        return json.load(response)


def readings_for(device_id, ts_from, ts_to):
    out, start = [], ts_from
    while True:
        page = get(f"/v1/devices/{device_id}/readings?from={start}&to={ts_to}&limit=5000&include_invalid=true")
        out += page["readings"]
        if not page.get("truncated") or not page["readings"]:
            break
        start = max(r["ts"] for r in page["readings"]) + 1
    return sorted({r["ts"]: r for r in out}.values(), key=lambda r: r["ts"])


def real(readings, edges):
    return [r for r in readings if r.get("valid") and not r.get("imputed") and r["sys"].get("boot") != "brownout"
            and r["ble"].get("rssi_edges") == edges and not r["ble"]["overflow"]]


def local_ms(text):
    return int(datetime.fromisoformat(text).astimezone().timestamp() * 1000)


def clamp(x, lo, hi):
    return max(lo, min(hi, x))


def median_vec(vectors):
    return [statistics.median(col) for col in zip(*vectors)]


class Spot:
    def __init__(self, device, readings):
        cal = device["calibration"]
        self.device, self.id = device, device["device_id"]
        self.edges, self.base = cal["edges"], cal["baseline"]
        self.stored = readings          # everything, to find where nothing was sent
        self.readings = real(readings, self.edges)
        self.exclude = device.get("exclude") or []
        # Busyness weighting, so the ends match in busyness; all devices if not calibrated.
        self.w = C.weights(self.edges, cal["threshold"]) if cal.get("threshold") is not None else [1.0] * (len(self.edges) + 1)

    def excess(self, counts):
        return [max(0.0, c - b) for c, b in zip(counts, self.base)]

    def summary(self, rs):
        """Median excess bins, sound and random-address share of some readings."""
        sound = {k: statistics.median(r["sound"][k] for r in rs) for k in SOUND_KEYS}
        share = statistics.median(r["ble"]["random_addr"] / r["ble"]["total"] if r["ble"]["total"] else 0 for r in rs)
        return {"excess": median_vec([self.excess(r["ble"]["rssi_counts"]) for r in rs]), "sound": sound, "share": share}

    def around(self, t, shifts):
        """The spot near t + each shift, or None if it has too little there."""
        rs = [r for r in self.readings
              if any(abs(r["ts"] - (t + shift)) <= REF_HALF_WINDOW_MS for shift in shifts)
              and not any(x["from"] <= r["ts"] < x["to"] for x in self.exclude)]
        return self.summary(rs) if len(rs) >= MIN_REF_READINGS else None

    def reference(self, t):
        """The spot a day before and a day after t."""
        return self.around(t, (-DAY_MS, DAY_MS))

    def gaps(self, start, end):
        rs = self.stored
        return [(a, b) for a, b in zip(rs, rs[1:])
                if b["ts"] - a["ts"] > MIN_GAP_MS and a["ts"] < end and b["ts"] > start]


def shape(spots, me, t_left, t_right, times):
    """0..1 at each time: how far the other spots moved from their value at
    t_left toward their value at t_right over the same hours (or, failing
    that, a day away). A straight line if no other spot covers those hours or
    moved enough to say."""
    curves = []
    for s in spots:
        if s is me:
            continue
        for shifts in ((0,), (-DAY_MS, DAY_MS)):
            refs = [s.around(t, shifts) for t in [t_left, *times, t_right]]
            if all(r is not None for r in refs):
                break
        else:
            continue
        totals = [sum(r["excess"]) for r in refs]
        span = totals[-1] - totals[0]
        if abs(span) < 5:
            continue
        curves.append([clamp((v - totals[0]) / span, 0, 1) for v in totals[1:-1]])
    if not curves:
        return [(t - t_left) / (t_right - t_left) for t in times], 0
    return [statistics.mean(c[i] for c in curves) for i in range(len(times))], len(curves)


def estimate(spot, spots, a, b):
    step = (a.get("interval_s") or 120) * 1000
    times = list(range(a["ts"] + step, b["ts"] - step // 2, step))
    before = [r for r in spot.readings if r["ts"] <= a["ts"]][-ANCHOR_READINGS:]
    after = [r for r in spot.readings if r["ts"] >= b["ts"]][:ANCHOR_READINGS]
    pre, post = spot.summary(before), spot.summary(after)
    refs = [spot.reference(t) for t in times]

    # Runs of times that do or do not have a day-before reference.
    runs, i = [], 0
    while i < len(times):
        j = i
        while j < len(times) and (refs[j] is None) == (refs[i] is None):
            j += 1
        runs.append((i, j, refs[i] is not None))
        i = j

    out = [None] * len(times)
    notes = []
    for i, j, has_ref in runs:
        if has_ref:
            def ratio(anchor, ref):
                total = C.weighted(ref["excess"], spot.w)
                return 1.0 if total < 3 else clamp(C.weighted(anchor["excess"], spot.w) / total, *SCALE_LIMITS)

            def shift(anchor, ref):
                return clamp(anchor["sound"]["avg_dbfs"] - ref["sound"]["avg_dbfs"], -SOUND_SHIFT_LIMIT_DB, SOUND_SHIFT_LIMIT_DB)
            s0 = ratio(pre, refs[i]) if i == 0 else 1.0
            s1 = ratio(post, refs[j - 1]) if j == len(times) else 1.0
            d0 = shift(pre, refs[i]) if i == 0 else 0.0
            d1 = shift(post, refs[j - 1]) if j == len(times) else 0.0
            for k in range(i, j):
                f = (k - i) / max(1, j - 1 - i)
                s, d = s0 + (s1 - s0) * f, d0 + (d1 - d0) * f
                ref = refs[k]
                out[k] = {"excess": [e * s for e in ref["excess"]],
                          "sound": {**{x: ref["sound"][x] + d for x in SOUND_KEYS[:3]}, "std_db": ref["sound"]["std_db"]},
                          "share": ref["share"]}
            notes.append(f"{fmt(times[i])}-{fmt(times[j - 1])} from a day away (scale {s0:.2f} to {s1:.2f})")
        else:
            left = pre if i == 0 else out[i - 1]
            right = post if j == len(times) else None
            if right is None:  # the next run has a reference; meet its first value
                ref = refs[j]
                right = {"excess": ref["excess"], "sound": ref["sound"], "share": ref["share"]}
            t_left = a["ts"] if i == 0 else times[i - 1]
            t_right = b["ts"] if j == len(times) else times[j]
            weights, used = shape(spots, spot, t_left, t_right, times[i:j])
            for k, w in zip(range(i, j), weights):
                out[k] = {"excess": [l + (r - l) * w for l, r in zip(left["excess"], right["excess"])],
                          "sound": {x: left["sound"][x] + (right["sound"][x] - left["sound"][x]) * w for x in SOUND_KEYS},
                          "share": left["share"] + (right["share"] - left["share"]) * w}
            how = f"the shape of {used} other spot(s)" if used else "a straight line"
            notes.append(f"{fmt(times[i])}-{fmt(times[j - 1])} along {how}")

    template = before[-1]
    built = []
    for t, est in zip(times, out):
        counts = [max(0, round(b + e)) for b, e in zip(spot.base, est["excess"])]
        total = sum(counts)
        strong = sum(c for c, center in zip(counts, C.bin_centers(spot.edges)) if center >= template["ble"]["rssi_threshold"])
        built.append({
            "device_id": spot.id, "ts": t, "received_at": int(time.time() * 1000), "valid": True,
            "flags": ["imputed"], "imputed": True, "fw": template["fw"], "seq": 0, "age_s": 0,
            "interval_s": template["interval_s"],
            "ble": {"scan_ms": template["ble"]["scan_ms"], "total": total, "strong": strong,
                    "random_addr": round(total * est["share"]), "rssi_threshold": template["ble"]["rssi_threshold"],
                    "overflow": False, "rssi_edges": spot.edges, "rssi_counts": counts},
            "sound": {"sample_ms": template["sound"]["sample_ms"],
                      **{k: round(est["sound"][k], 1) for k in SOUND_KEYS}},
            "sys": {"wifi_rssi": template["sys"]["wifi_rssi"], "awake_ms": template["sys"]["awake_ms"],
                    "upload_failures": 0, "boot": "sleep", "dropped": 0},
        })
    return built, notes


def fmt(ms):
    return datetime.fromtimestamp(ms / 1000).strftime("%a %H:%M")


def table():
    import boto3
    name = boto3.client("cloudformation", region_name=REGION).describe_stack_resource(
        StackName=STACK, LogicalResourceId="ReadingsTable")["StackResourceDetail"]["PhysicalResourceId"]
    return boto3.resource("dynamodb", region_name=REGION).Table(name)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("start")
    p.add_argument("end")
    p.add_argument("--device", action="append")
    p.add_argument("--out", default="imputed.json")
    group = p.add_mutually_exclusive_group()
    group.add_argument("--write", action="store_true")
    group.add_argument("--remove", action="store_true")
    args = p.parse_args()
    start, end = local_ms(args.start), local_ms(args.end)
    devices = [d for d in get("/v1/devices")["devices"] if (d.get("calibration") or {}).get("baseline")]

    if args.remove:
        from boto3.dynamodb.conditions import Key
        t = table()
        for d in devices:
            if args.device and d["device_id"] not in args.device:
                continue
            items = t.query(KeyConditionExpression=Key("device_id").eq(d["device_id"]) & Key("ts").between(start, end))["Items"]
            gone = [i for i in items if i.get("imputed")]
            with t.batch_writer() as batch:
                for i in gone:
                    batch.delete_item(Key={"device_id": i["device_id"], "ts": i["ts"]})
            print(f"{d.get('location')}: removed {len(gone)} imputed readings")
        return

    spots = [Spot(d, readings_for(d["device_id"], start - DAY_MS - 3_600_000, end + DAY_MS + 3_600_000)) for d in devices]
    everything = []
    for spot in spots:
        if args.device and spot.id not in args.device:
            continue
        for a, b in spot.gaps(start, end):
            built, notes = estimate(spot, spots, a, b)
            everything += built
            print(f"{spot.device.get('location')}: {fmt(a['ts'])} to {fmt(b['ts'])}, {len(built)} readings")
            for n in notes:
                print("   ", n)
    Path(args.out).write_text(json.dumps(everything))
    print(f"saved {len(everything)} estimated readings to {args.out}")

    if args.write:
        from boto3.dynamodb.conditions import Attr
        t = table()
        written = 0
        for r in everything:
            try:
                t.put_item(Item=json.loads(json.dumps(r), parse_float=__import__("decimal").Decimal),
                           ConditionExpression=Attr("device_id").not_exists())
                written += 1
            except t.meta.client.exceptions.ConditionalCheckFailedException:
                pass  # a real reading has this exact ms; keep it
        print(f"stored {written} of {len(everything)}")


if __name__ == "__main__":
    main()
