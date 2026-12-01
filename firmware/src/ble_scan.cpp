#include "ble_scan.h"

#include <Arduino.h>
#include <NimBLEDevice.h>
#include <esp_log.h>

#include "config.h"

namespace {

features::BleSeen slots[BLE_TABLE_SIZE];
features::AddressTable table(slots, BLE_TABLE_SIZE);
SemaphoreHandle_t scan_done = nullptr;

class Callbacks : public NimBLEScanCallbacks {
  // Called on the NimBLE task for every advertisement, duplicates included,
  // so each address keeps its strongest RSSI.
  void onResult(const NimBLEAdvertisedDevice* device) override {
    const NimBLEAddress& a = device->getAddress();
    const uint8_t type = a.getType();
    table.add(a.getVal(), type == BLE_ADDR_RANDOM || type == BLE_ADDR_RANDOM_ID,
              device->getRSSI());
  }

  void onScanEnd(const NimBLEScanResults&, int) override { xSemaphoreGive(scan_done); }
};

Callbacks callbacks;

}  // namespace

bool ble_scan_begin(uint32_t duration_ms) {
  if (scan_done == nullptr) scan_done = xSemaphoreCreateBinary();
  xSemaphoreTake(scan_done, 0);
  table.wipe();

  // Backstop for the privacy rule: no NimBLE host log line reaches serial.
  esp_log_level_set("NimBLE", ESP_LOG_NONE);
  if (!NimBLEDevice::init("")) return false;
  NimBLEScan* scan = NimBLEDevice::getScan();
  scan->setScanCallbacks(&callbacks, true);  // every report, for the best RSSI
  // Passive scan sends no scan requests, and nothing here advertises, so the
  // board only listens.
  scan->setActiveScan(false);
  scan->setMaxResults(0);                    // library keeps no copy of results
  scan->setInterval(BLE_SCAN_INTERVAL_MS);
  scan->setWindow(BLE_SCAN_WINDOW_MS);
  if (!scan->start(duration_ms, false, true)) {
    NimBLEDevice::deinit(true);
    return false;
  }
  return true;
}

bool ble_scan_end(uint32_t timeout_ms) {
  const bool finished = xSemaphoreTake(scan_done, pdMS_TO_TICKS(timeout_ms)) == pdTRUE;
  if (!finished) NimBLEDevice::getScan()->stop();
  NimBLEDevice::deinit(true);
  return finished;
}

const features::AddressTable& ble_table() { return table; }

void ble_wipe() { table.wipe(); }
