"""Busyness calibration (design.md section 6.4): the math, the hourly job, and its inputs."""
import copy
import json
from datetime import datetime

import pytest

from common import calibration as cal
from conftest import ADMIN_KEY

EDGES = [-60, -70]           # three bins, centers -57.5, -65, -72.5
DAY = 86_400_000


def local(y, mo, d, h, mi=0):
    return int(datetime(y, mo, d, h, mi, tzinfo=cal.LOCAL).timestamp() * 1000)


def reading(ts, counts, interval_s=300, **changes):
    r = {"ts": ts, "valid": True, "interval_s": interval_s,
         "ble": {"overflow": False, "rssi_edges": EDGES, "rssi_counts": list(counts)}, "sys": {"boot": "sleep"}}
    r.update(changes)
    return r


def day(date, quiet=(1, 0, 12), busy=(31, 40, 52), interval_s=300):
    """24 hours: quiet at 3 to 5 AM, busy at 8 PM for an hour, in between otherwise."""
    start = local(*date, 0)
    out = []
    for i in range(86_400 // interval_s):
        hour = i * interval_s / 3600
        counts = quiet if 3 <= hour < 5 else busy if 20 <= hour < 21 else (6, 6, 20)
        out.append(reading(start + i * interval_s * 1000, counts, interval_s))
    return out


def test_weighting_example_shared_with_the_website():
    # web/app.test.js checks the same numbers.
    net = cal.net_bins([10, 10, 10], [1, 0, 12])
    assert net == [9, 10, 0]  # bin by bin, never below zero
    assert cal.weighted(net, cal.weights(EDGES, -65, width=4)) == pytest.approx(12.8033, abs=1e-3)


def test_close_devices_count_fully_and_far_ones_barely():
    w = cal.weights([-40, -50, -60, -70, -80, -90, -100], -70)
    assert w[0] > 0.999 and w[-1] < 0.001
    assert w == sorted(w, reverse=True)


@pytest.mark.parametrize("interval_s", [120, 300])
def test_order_baseline_then_max_then_cutoff(interval_s):
    result = cal.calibrate(day((2026, 12, 3), interval_s=interval_s), 30)
    assert result["status"] == "ready"
    assert result["baseline"] == [1, 0, 12]            # the quiet hour, as a distribution
    assert result["peak"]["bins"] == [31, 40, 52]      # the busiest 20 minutes
    assert local(2026, 12, 3, 20) <= result["peak"]["from"] < local(2026, 12, 3, 21)
    # The max within the cutoff is 90% of capacity: 30 people * 2 devices * 0.9.
    net = cal.net_bins(result["peak"]["bins"], result["baseline"])
    assert cal.weighted(net, cal.weights(EDGES, result["threshold"])) == pytest.approx(54, abs=0.01)


def test_baseline_averages_nightly_minimums():
    readings = day((2026, 12, 3), quiet=(0, 0, 10)) + day((2026, 12, 4), quiet=(2, 0, 20))
    base, nights = cal.baseline(readings)
    assert base == [1, 0, 15] and nights == ["2026-12-03", "2026-12-04"]


def test_only_the_last_seven_nights_count():
    readings = [r for d in range(1, 11) for r in day((2026, 12, d), quiet=(d, 0, 0))]
    base, nights = cal.baseline(readings)
    assert nights[0] == "2026-12-04" and len(nights) == 7 and base[0] == 7


def test_an_evening_alone_is_not_a_baseline():
    evening = [r for r in day((2026, 12, 3)) if r["ts"] >= local(2026, 12, 3, 18)]
    assert cal.calibrate(evening, 30)["status"] == "needs_baseline"


def test_a_single_odd_reading_does_not_set_the_max():
    readings = day((2026, 12, 3))
    readings[150]["ble"]["rssi_counts"] = [500, 500, 500]
    spiked = cal.calibrate(readings, 30)["peak"]["bins"]
    assert spiked[0] < 200  # averaged over 20 minutes


def test_brownouts_invalid_overflow_and_excluded_times_are_left_out():
    readings = day((2026, 12, 3))
    for r in readings[:3]:
        r["sys"] = {"boot": "brownout"}
    readings[3]["valid"] = False
    readings[4]["ble"]["overflow"] = True
    kept = cal.usable(readings, [{"from": readings[5]["ts"], "to": readings[7]["ts"]}])
    assert kept[0]["ts"] == readings[7]["ts"] and len(kept) == len(readings) - 7


def test_estimated_readings_are_left_out():
    readings = day((2026, 12, 3))
    for r in readings[:10]:
        r["imputed"] = True
    kept = cal.usable(readings)
    assert kept[0]["ts"] == readings[10]["ts"] and len(kept) == len(readings) - 10


def test_excluding_the_event_changes_the_max():
    window = [{"from": local(2026, 12, 3, 19), "to": local(2026, 12, 3, 22)}]
    result = cal.calibrate(day((2026, 12, 3)), 4, window)
    assert result["peak"]["bins"] == [6, 6, 20]


def test_a_cutoff_weaker_than_the_limit_is_not_saved():
    result = cal.calibrate(day((2026, 12, 3), quiet=(0, 0, 0), busy=(100, 100, 100)), 166)
    assert result["status"] == "needs_max" and "threshold" not in result
    assert result["candidate_threshold"] < cal.MIN_THRESHOLD


def test_more_people_than_devices_heard_needs_a_max():
    result = cal.calibrate(day((2026, 12, 3)), 5000)
    assert result["status"] == "needs_max" and "candidate_threshold" not in result


def over_day(date, close=(90, 0, 12)):
    """A normal day, plus 2 PM to 3 PM with fewer devices in total but closer ones."""
    readings = day(date)
    for r in readings:
        if local(*date, 14) <= r["ts"] < local(*date, 15):
            r["ble"]["rssi_counts"] = list(close)
    return readings


def percent(result, bins):
    net = cal.net_bins(bins, result["baseline"])
    devices = cal.weighted(net, cal.weights(result["edges"], result["threshold"]))
    return devices / result["devices_at_max"] * result["percent_at_max"]


def test_the_max_is_the_busiest_close_devices_not_the_most_devices():
    result = cal.calibrate(over_day((2026, 12, 3)), 30)
    assert result["peak"]["bins"] == [90, 0, 12]   # 102 devices, but mostly close
    assert percent(result, [90, 0, 12]) == pytest.approx(90, abs=0.05)
    assert percent(result, [31, 40, 52]) < 90      # 123 devices, fewer of them close
    assert "over" not in result
    # It is the strictest of the cutoffs each window would need on its own.
    alone = [cal.solve_threshold(cal.net_bins(w[0], result["baseline"]), EDGES, 54)
             for w in cal.windows(cal.usable(over_day((2026, 12, 3))), cal.PEAK_WINDOW_S)]
    assert result["threshold"] == pytest.approx(max(t for t in alone if t is not None), abs=0.01)


def test_a_held_max_going_over_100_refits_the_cutoff_to_95():
    held = cal.calibrate(day((2026, 12, 3)), 30, max_percent=90)
    result = cal.calibrate(over_day((2026, 12, 4)), 30, previous=held, max_percent=90)
    assert result["peak"]["bins"] == [31, 40, 52] and result["over"]["bins"] == [90, 0, 12]
    assert percent(result, [90, 0, 12]) == pytest.approx(95, abs=0.05)
    assert percent(result, [31, 40, 52]) < 90
    assert result["threshold"] > held["threshold"]


def test_staying_under_100_leaves_the_max_at_90():
    result = cal.calibrate(day((2026, 12, 3)), 30)
    assert "over" not in result and percent(result, result["peak"]["bins"]) == pytest.approx(90, abs=0.05)


def test_the_over_100_fix_outlives_the_history_until_excluded():
    held = cal.calibrate(day((2026, 12, 2)), 30, max_percent=90)
    old = cal.calibrate(over_day((2026, 12, 3)), 30, previous=held, max_percent=90)
    later = cal.calibrate(day((2026, 12, 20)), 30, previous=old, max_percent=90)
    assert later["over"] == old["over"] and later["threshold"] == pytest.approx(old["threshold"], abs=0.01)
    dropped = cal.calibrate(day((2026, 12, 20)), 30, [{"from": 0, "to": local(2026, 12, 4, 0)}], old, 90)
    assert "over" not in dropped


def test_a_spot_can_fit_its_max_to_another_percentage_and_hold_it():
    first = cal.calibrate(day((2026, 12, 3)), 30, max_percent=50)
    assert first["devices_at_max"] == 30 and first["percent_at_max"] == 50
    assert percent(first, first["peak"]["bins"]) == pytest.approx(50, abs=0.05)
    busier = cal.calibrate(day((2026, 12, 4), busy=(45, 60, 70)), 30, previous=first, max_percent=50)
    assert busier["peak"] == first["peak"]            # held, so the busier time reads higher
    assert 60 < percent(busier, [45, 60, 70]) < 100
    # Back to the default, the busier time is the max again.
    normal = cal.calibrate(day((2026, 12, 4), busy=(45, 60, 70)), 30, previous=busier)
    assert normal["peak"]["bins"] == [45, 60, 70] and normal["percent_at_max"] == 90


def test_a_held_max_still_refits_when_it_goes_over_100():
    first = cal.calibrate(day((2026, 12, 3)), 30, max_percent=50)
    result = cal.calibrate(day((2026, 12, 4), busy=(150, 150, 150)), 30, previous=first, max_percent=50)
    assert percent(result, [150, 150, 150]) == pytest.approx(95, abs=0.05)


def test_a_max_held_at_exactly_100_is_not_over():
    first = cal.calibrate(day((2026, 12, 3)), 30, max_percent=100)
    assert "over" not in first and percent(first, first["peak"]["bins"]) == pytest.approx(100, abs=0.05)
    again = cal.calibrate(day((2026, 12, 3)), 30, previous=first, max_percent=100)
    assert "over" not in again and percent(again, again["peak"]["bins"]) == pytest.approx(100, abs=0.05)


def test_without_a_max_people_the_baseline_is_still_kept():
    result = cal.calibrate(day((2026, 12, 3)), None)
    assert result["status"] == "needs_max_people" and result["baseline"] == [1, 0, 12]


def test_an_old_max_is_kept_until_a_new_one_beats_it():
    old = cal.calibrate(day((2026, 12, 3), busy=(60, 60, 60)), 30)
    later = cal.calibrate(day((2026, 12, 20)), 30, previous=old)
    assert later["peak"] == old["peak"]
    bigger = cal.calibrate(day((2026, 12, 21), busy=(90, 90, 90)), 30, previous=later)
    assert bigger["peak"]["bins"] == [90, 90, 90] and bigger["threshold"] > later["threshold"]


def test_an_old_max_is_dropped_once_its_time_is_excluded():
    old = cal.calibrate(day((2026, 12, 3), busy=(60, 60, 60)), 30)
    result = cal.calibrate(day((2026, 12, 20)), 30, [{"from": 0, "to": local(2026, 12, 4, 0)}], old)
    assert result["peak"]["bins"] == [31, 40, 52]


# --- inputs and the hourly job ----------------------------------------------

def put(body, key=ADMIN_KEY):
    from api import app
    from conftest import make_event
    result = app.handler(make_event("PUT /v1/devices/{id}", body=body, key=key,
                                    path_params={"id": "xiao-a1b2c3"}), None)
    return result["statusCode"], json.loads(result["body"])


def test_max_people_and_exclude_can_be_set(post_reading, sample):
    post_reading(sample)
    assert put({"max_percent": 50})[1]["max_percent"] == 50
    status, body = put({"max_people": 70, "exclude": [{"from": 1, "to": 2}]})
    assert status == 200 and body["max_people"] == 70 and body["exclude"] == [{"from": 1, "to": 2}]
    assert put({"max_people": 70}, key="wrong")[0] == 401


def test_last_charged_can_be_set_and_cleared(backend, post_reading, sample):
    post_reading(sample)
    assert put({"last_charged": backend.now})[1]["last_charged"] == backend.now
    assert put({"last_charged": None})[1]["last_charged"] is None


@pytest.mark.parametrize("value", [0, -1, 1.5, "now", True, 99_999_999_999_999])
def test_bad_last_charged_is_rejected(post_reading, sample, value):
    post_reading(sample)
    assert put({"last_charged": value})[0] == 400


@pytest.mark.parametrize("body", [
    {"max_people": 0}, {"max_people": 1.5}, {"max_people": "70"}, {"max_people": True},
    {"max_percent": 0}, {"max_percent": 101}, {"max_percent": 50.5},
    {"exclude": {}}, {"exclude": [{"from": 2, "to": 1}]}, {"exclude": [{"from": 1}]},
    {"exclude": [{"from": 1, "to": 2, "x": 3}]}, {"exclude": [{"from": 1, "to": 2}] * 21},
    {"calibration": {}},
])
def test_bad_calibration_input_is_rejected(post_reading, sample, body):
    post_reading(sample)
    assert put(body)[0] == 400


def test_hourly_job_saves_the_calibration_and_nothing_else(backend, post_reading, call_api, sample, monkeypatch):
    from calibrate import app
    from common import store

    post_reading(sample)
    put({"max_people": 30, "location": "Perkins"})
    before = store.get_device("xiao-a1b2c3")
    monkeypatch.setattr(store, "query_readings", lambda *a, **k: (day((2026, 12, 3)), False))
    assert app.handler({}, None) == {"xiao-a1b2c3": "ready"}
    after = store.get_device("xiao-a1b2c3")
    saved = after.pop("calibration")
    assert after == before
    assert saved["status"] == "ready" and saved["updated_at"] == backend.now and saved["devices_at_max"] == 54
    assert saved["percent_at_max"] == 90
    [view] = call_api("GET /v1/devices")[1]["devices"]
    assert view["calibration"] == saved and view["location"] == "Perkins"


def test_one_failing_spot_does_not_stop_the_others(post_reading, sample, monkeypatch):
    from calibrate import app
    from common import store

    post_reading(sample)
    post_reading({**copy.deepcopy(sample), "device_id": "xiao-ffffff"})

    def query(device_id, **_):
        if device_id == "xiao-a1b2c3":
            raise RuntimeError("boom")
        return day((2026, 12, 3)), False

    monkeypatch.setattr(store, "query_readings", query)
    with pytest.raises(RuntimeError, match="xiao-a1b2c3"):
        app.handler({}, None)
    assert store.get_device("xiao-ffffff")["calibration"]["status"] == "needs_max_people"


def test_a_quiet_spot_keeps_its_calibration(post_reading, sample, monkeypatch):
    from calibrate import app
    from common import store

    post_reading(sample)
    store.set_calibration("xiao-a1b2c3", {"status": "ready", "threshold": -70.5})
    monkeypatch.setattr(store, "query_readings", lambda *a, **k: ([], False))
    app.handler({}, None)
    assert store.get_device("xiao-a1b2c3")["calibration"]["threshold"] == -70.5
