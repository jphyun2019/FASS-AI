"""Busyness calibration for one spot (design.md section 6.4). Pure functions.

1. Baseline: the spot's quietest hour each night, as a whole distribution over
   the signal bins, averaged over recent nights. Subtract it bin by bin.
2. Max and cutoff together. A device at RSSI r counts
   1 / (1 + exp(-(r - T) / WIDTH_DB)), so close devices count about 1, far
   ones about 0, and only devices near T are in between. Each 20 minutes alone
   has one T at which it weighs 90% of capacity (max_people * 2 devices * 0.9).
   The strictest of those is T, and its 20 minutes is the max: raising T lowers
   every window, so nothing else can read above it.
3. A held max (max_percent) can be passed. If any 20 minutes would then read
   over 100%, T is raised until the busiest reads PERCENT_WHEN_OVER. That window
   is kept, so the fix outlives the history.
4. Busyness is the weighted devices now over full capacity.

web/app.js holds the same weighting (weightedDevices); keep the two in step.
"""
import math
from datetime import datetime

from dateutil import tz  # ships with boto3, with its own time zone data

WIDTH_DB = 3.5           # smaller is stricter; 4.0 until Dec 2, 2026
DEVICES_PER_PERSON = 2
PERCENT_AT_MAX = 90      # max_people is capacity; the busiest time seen is taken as this much of it
PERCENT_WHEN_OVER = 95   # where a window that read over 100% is refitted to
OVER_TOLERANCE = 1.005   # "over 100%" means past 100.5%, so a max held at exactly 100% is not over
BASELINE_WINDOW_S = 3600
BASELINE_NIGHTS = 7
PEAK_WINDOW_S = 1200
MIN_COVERAGE = 0.75     # share of a window its readings must cover
NIGHT_HOURS = (3, 9)    # a day has a baseline only if it has a full hour ending in here (local)
MIN_THRESHOLD = -82.0   # a weaker solution counts the rest of the building: no usable max yet
LOCAL = tz.gettz("America/New_York")


def bin_centers(edges):
    middle = [(a + b) / 2 for a, b in zip(edges, edges[1:])]
    return [edges[0] + 2.5] + middle + [edges[-1] - 2.5]


def weights(edges, threshold, width=WIDTH_DB):
    return [1 / (1 + math.exp(-(c - threshold) / width)) for c in bin_centers(edges)]


def net_bins(counts, baseline):
    return [max(0.0, c - b) for c, b in zip(counts, baseline)]


def weighted(net, w):
    return sum(n * x for n, x in zip(net, w))


def usable(readings, exclude=()):
    """Readings that may set a min or max, oldest first: real (not estimated by
    scripts/fill_gap.py), valid, complete, not from a brownout, outside the
    excluded times, and on the newest bin edges."""
    kept = [
        r for r in readings
        if r.get("valid") and not r.get("imputed") and not r["ble"]["overflow"] and r["sys"].get("boot") != "brownout"
        and r["ble"].get("rssi_edges")
        and len(r["ble"].get("rssi_counts") or []) == len(r["ble"]["rssi_edges"]) + 1
        and not any(x["from"] <= r["ts"] < x["to"] for x in exclude)
    ]
    kept.sort(key=lambda r: r["ts"])
    if not kept:
        return []
    edges = kept[-1]["ble"]["rssi_edges"]
    return [r for r in kept if r["ble"]["rssi_edges"] == edges]


def windows(readings, seconds):
    """(mean bins, from, to) for the `seconds` ending at each reading. Coverage
    is judged from interval_s, so it works at any reading interval."""
    out, start, covered, sums = [], 0, 0, None
    for end, r in enumerate(readings):
        counts = r["ble"]["rssi_counts"]
        sums = list(counts) if sums is None else [s + c for s, c in zip(sums, counts)]
        covered += r["interval_s"]
        while readings[start]["ts"] <= r["ts"] - seconds * 1000:
            sums = [s - c for s, c in zip(sums, readings[start]["ble"]["rssi_counts"])]
            covered -= readings[start]["interval_s"]
            start += 1
        if covered >= MIN_COVERAGE * seconds:
            n = end - start + 1
            out.append(([s / n for s in sums], readings[start]["ts"], r["ts"]))
    return out


def baseline(readings):
    """(mean of the nightly quietest-hour distributions, dates used) or (None, [])."""
    days = {}
    for window in windows(readings, BASELINE_WINDOW_S):
        days.setdefault(datetime.fromtimestamp(window[2] / 1000, LOCAL).date(), []).append(window)
    nights = {
        day: min(ws, key=lambda w: sum(w[0]))[0]
        for day, ws in days.items()
        if any(NIGHT_HOURS[0] <= datetime.fromtimestamp(w[2] / 1000, LOCAL).hour < NIGHT_HOURS[1] for w in ws)
    }
    dates = sorted(nights)[-BASELINE_NIGHTS:]
    if not dates:
        return None, []
    vectors = [nights[d] for d in dates]
    return [sum(column) / len(vectors) for column in zip(*vectors)], [d.isoformat() for d in dates]


def solve_threshold(net, edges, target):
    """T at which this distribution weighs `target` devices; None if it has too few."""
    if sum(net) <= target:
        return None
    low, high = -160.0, 0.0  # weighted() falls as T rises
    for _ in range(60):
        mid = (low + high) / 2
        if weighted(net, weights(edges, mid)) > target:
            low = mid
        else:
            high = mid
    return (low + high) / 2


def solve_threshold(net, edges, target):
    """T at which this distribution weighs `target` devices; None if it has too few."""
    if sum(net) <= target:
        return None
    low, high = -160.0, 0.0  # weighted() falls as T rises
    for _ in range(60):
        mid = (low + high) / 2
        if weighted(net, weights(edges, mid)) > target:
            low = mid
        else:
            high = mid
    return (low + high) / 2


def find_max(candidates, base):
    """(net bins, window) of the window with the most devices once the baseline is subtracted."""
    return max(((net_bins(c[0], base), c) for c in candidates), key=lambda x: sum(x[0]), default=(None, None))


def _nets(candidates, base):
    return [(net_bins(c[0], base), c) for c in candidates]


def _busiest(nets, edges, threshold):
    """(devices, net bins, window) weighing the most at this cutoff."""
    w = weights(edges, threshold)
    return max(((weighted(net, w), net, c) for net, c in nets), key=lambda x: x[0])


def _tighten(threshold, window, nets, edges, goal):
    """Raise T, one busiest window at a time, until none weighs more than goal."""
    while True:
        devices, net, busiest = _busiest(nets, edges, threshold)
        if devices <= goal * (1 + 1e-6):
            return threshold, window
        threshold, window = solve_threshold(net, edges, goal), busiest


def solve_max(candidates, base, edges, target):
    """(T, window): the max and the cutoff together. Each window alone has one
    cutoff at which it weighs `target`; the strictest of those is T, and its
    window is the max. Every other window then weighs `target` or less."""
    if not candidates:
        return None, None
    nets = _nets(candidates, base)
    net, window = max(nets, key=lambda x: sum(x[0]))
    threshold = solve_threshold(net, edges, target)
    if threshold is None:  # the window with the most devices has too few, so all do
        return None, None
    return _tighten(threshold, window, nets, edges, target)


def refit_over_full(threshold, candidates, base, edges, full):
    """(T, window): T raised so no candidate reads over 100%, the busiest then
    reading PERCENT_WHEN_OVER; (T unchanged, None) if none was over. Only a held
    max can let a window go over: otherwise the max is already the busiest."""
    nets = _nets(candidates, base)
    if _busiest(nets, edges, threshold)[0] <= full * OVER_TOLERANCE:
        return threshold, None
    return _tighten(threshold, None, nets, edges, full * PERCENT_WHEN_OVER / 100)


def _stored(window):
    return {"bins": [round(b, 3) for b in window[0]], "from": window[1], "to": window[2]}


def calibrate(readings, max_people, exclude=(), previous=None, max_percent=None):
    """The calibration to store for a spot. `previous` keeps an older max alive
    after its readings leave the history that is loaded. `max_percent` is for a
    spot whose max so far is known not to be full: that max is taken as this
    much of capacity and then held, so busier times read above it."""
    good = usable(readings, exclude)
    if not good:
        return {"status": "needs_data"}
    edges = good[-1]["ble"]["rssi_edges"]
    base, nights = baseline(good)
    if base is None:
        return {"status": "needs_baseline", "edges": edges}
    result = {"status": "needs_max_people", "edges": edges, "baseline": [round(b, 3) for b in base], "nights": nights}
    if not max_people:
        return result

    percent_at_max = max_percent or PERCENT_AT_MAX
    candidates = windows(good, PEAK_WINDOW_S)
    held = None
    for name in ("peak", "over"):
        old = (previous or {}).get(name)
        if old and previous.get("edges") == edges and not any(
                x["from"] <= old["to"] and old["from"] < x["to"] for x in exclude):
            candidates.append((old["bins"], old["from"], old["to"]))
            if name == "peak" and max_percent and previous.get("percent_at_max") == max_percent:
                held = candidates[-1]
    target = max_people * DEVICES_PER_PERSON * percent_at_max / 100
    # Solve on the rounded baseline that is stored, so the site agrees exactly.
    threshold, window = solve_max([held] if held else candidates, result["baseline"], edges, target)
    result.update(max_people=max_people, devices_at_max=round(target, 3), percent_at_max=percent_at_max, width_db=WIDTH_DB)
    if threshold is None or threshold < MIN_THRESHOLD:
        result["status"] = "needs_max"
        if threshold is not None:
            result["candidate_threshold"] = round(threshold, 2)
        return result
    result["peak"] = _stored(window)
    threshold, over = refit_over_full(
        threshold, candidates, result["baseline"], edges, max_people * DEVICES_PER_PERSON)
    if over:
        result["over"] = _stored(over)
    result.update(status="ready", threshold=round(threshold, 3))
    return result
