#!/usr/bin/env bash
# Flash one board and print its device ID and WiFi MAC (for DukeReg).
#
#   1. Plug the board into this computer with USB-C.
#   2. Put it in download mode: hold B (BOOT), tap R (RESET), release B.
#   3. ./scripts/flash.sh            (production build; or: ./scripts/flash.sh dev)
#   4. Press R once to start the new firmware.
set -euo pipefail
cd "$(dirname "$0")/../firmware"

ENV="${1:-prod}"

if [ ! -f include/secrets.h ]; then
  echo "Missing firmware/include/secrets.h. Copy include/secrets.example.h and fill it in." >&2
  exit 1
fi

port="$(ls /dev/cu.usbmodem* 2>/dev/null | head -1 || true)"
if [ -z "$port" ]; then
  echo "No board found. Plug it into this computer, hold B, tap R, release B, then rerun." >&2
  exit 1
fi

# Read the MAC first and leave the board in download mode for the upload.
mac="$(pio pkg exec -p tool-esptool -- esptool --port "$port" --after no-reset read-mac 2>/dev/null \
  | awk '/^MAC:/ { print toupper($2); exit }')"
if [ -z "$mac" ]; then
  echo "Board on $port did not answer. Put it in download mode again (hold B, tap R, release B)." >&2
  exit 1
fi

pio run -e "$ENV" -t upload --upload-port "$port"

hex="${mac//:/}"
echo
echo "Flashed $ENV build."
echo "  device ID:  xiao-$(echo "${hex: -6}" | tr 'A-Z' 'a-z')"
echo "  WiFi MAC:   $mac   (register this on DukeReg)"
echo "Press R (reset) once to start it."
