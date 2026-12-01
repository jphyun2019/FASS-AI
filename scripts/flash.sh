#!/usr/bin/env bash
# Flash one board and print its device ID and WiFi MAC (for DukeReg).
#
#   1. Plug the board into this computer with USB-C.
#   2. Put it in download mode: hold B (BOOT), tap R (RESET), release B.
#   3. ./scripts/flash.sh            (production build; or: ./scripts/flash.sh dev)
#   4. Press R once to start the new firmware.
set -uo pipefail
cd "$(dirname "$0")/../firmware" || exit 1

ENV="${1:-prod}"

if [ ! -f include/secrets.h ]; then
  echo "Missing firmware/include/secrets.h. Copy include/secrets.example.h and fill it in." >&2
  exit 1
fi

port="$(ls /dev/cu.usbmodem* 2>/dev/null | head -1)"
if [ -z "$port" ]; then
  echo "No board found. Plug it into this computer, hold B, tap R, release B, then rerun." >&2
  exit 1
fi

echo "Flashing the $ENV build to the board on $port ..."
log="$(mktemp)"
pio run -e "$ENV" -t upload --upload-port "$port" 2>&1 | tee "$log"
status=${PIPESTATUS[0]}
mac="$(awk '/^MAC:/ { print toupper($2); exit }' "$log")"
rm -f "$log"

echo
if [ "$status" -ne 0 ]; then
  echo "Flash FAILED (see above). Put the board in download mode again (hold B, tap R, release B) and rerun." >&2
  exit "$status"
fi
echo "Flashed $ENV build."
if [ -n "$mac" ]; then
  hex="${mac//:/}"
  echo "  device ID:  xiao-$(echo "${hex: -6}" | tr 'A-Z' 'a-z')"
  echo "  WiFi MAC:   $mac   (register this on DukeReg)"
else
  echo "  (MAC not found in the output; look for the 'MAC:' line above)"
fi
echo "Press R (reset) once to start it."
