// Passive BLE scan (docs/design.md section 4.2). Counts only: addresses stay
// in a RAM table that is wiped after counting and never printed or uploaded.
#pragma once

#include "features.h"

// Starts the Bluetooth stack and a passive scan of duration_ms in the
// background. Returns false if the scan did not start.
bool ble_scan_begin(uint32_t duration_ms);

// Waits for the scan to finish, then shuts the Bluetooth stack down so WiFi
// can use the radio. Returns false on timeout.
bool ble_scan_end(uint32_t timeout_ms);

// The addresses from the last scan. Valid between ble_scan_end and ble_wipe.
const features::AddressTable& ble_table();

// Zeroes the address table. Call as soon as the counts are read.
void ble_wipe();
