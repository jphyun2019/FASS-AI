#!/usr/bin/env python3
"""Set a device's location metadata through PUT /v1/devices/{id}.

  export ADMIN_API_KEY=...
  python3 backend/scripts/set_location.py --url https://xxxx.execute-api.us-east-1.amazonaws.com \
      xiao-a1b2c3 --location "Perkins 1st floor" --building Perkins --lat 36.0024 --lon -78.9385
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("device_id")
    parser.add_argument("--url", default=os.environ.get("API_URL"), help="API base URL (or env API_URL)")
    parser.add_argument("--location")
    parser.add_argument("--building")
    parser.add_argument("--lat", type=float)
    parser.add_argument("--lon", type=float)
    parser.add_argument("--notes")
    parser.add_argument("--max-people", type=int, help="the spot's capacity in people (calibration)")
    parser.add_argument("--max-percent", type=int,
                        help="how full the spot's max so far was, if not 90; that max is then held. 0 clears it.")
    parser.add_argument("--charged", nargs="?", const="now", metavar="WHEN",
                        help="when the battery was last charged: now, or a local time like 2026-12-02T11:50")
    parser.add_argument("--exclude", nargs=2, action="append", metavar=("FROM", "TO"),
                        help="local times, e.g. 2026-12-01T00:00 2026-12-01T20:45, left out of the min and max; "
                             "repeat for more. Replaces the stored list.")
    args = parser.parse_args()
    key = os.environ.get("ADMIN_API_KEY")
    if not args.url or not key:
        sys.exit("need --url (or API_URL) and the ADMIN_API_KEY environment variable")

    fields = {k: getattr(args, k) for k in ("location", "building", "lat", "lon", "notes", "max_people", "max_percent")}
    if args.charged:
        when = datetime.now() if args.charged == "now" else datetime.fromisoformat(args.charged)
        fields["last_charged"] = int(when.timestamp() * 1000)
    if args.exclude:
        fields["exclude"] = [
            {"from": int(datetime.fromisoformat(a).timestamp() * 1000),
             "to": int(datetime.fromisoformat(b).timestamp() * 1000)} for a, b in args.exclude]
    fields = {k: v for k, v in fields.items() if v is not None}
    if args.max_percent == 0:
        fields["max_percent"] = None  # back to the default
    if not fields:
        sys.exit("nothing to set; pass at least one of --location --building --lat --lon --notes --max-people --max-percent --charged --exclude")

    request = urllib.request.Request(
        f"{args.url.rstrip('/')}/v1/devices/{urllib.parse.quote(args.device_id, safe='')}",
        data=json.dumps(fields).encode(),
        headers={"content-type": "application/json", "x-api-key": key},
        method="PUT",
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as resp:
            print(resp.status, resp.read().decode())
    except urllib.error.HTTPError as exc:
        sys.exit(f"{exc.code} {exc.read().decode()}")


if __name__ == "__main__":
    main()
