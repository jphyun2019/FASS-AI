// Step 4 development build: prints the device ID, then sound features over
// serial in a loop. BLE (step 5), upload (step 6), and the deep-sleep cycle
// (step 7) come later.
#include <Arduino.h>
#include <esp_mac.h>

#include "config.h"
#include "features.h"
#include "sound.h"

#ifndef DEV_MODE
#error "Only the DEV_MODE build exists until step 7 adds the deep-sleep cycle."
#endif

namespace {

char device_id[12];

// Printed before every reading, since USB serial drops on reset and the
// boot output is easy to miss.
void print_identity() {
  // The board's own WiFi MAC, needed for DukeReg. Never another device's address.
  uint8_t mac[6];
  esp_read_mac(mac, ESP_MAC_WIFI_STA);
  features::format_device_id(mac, device_id);
  Serial.printf("fw %s  device %s  wifi_mac %02X:%02X:%02X:%02X:%02X:%02X\n", FW_VERSION,
                device_id, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}

}  // namespace

void setup() {
  Serial.begin(115200);
  const uint32_t start = millis();
  while (!Serial && millis() - start < 5000) delay(10);
}

void loop() {
  print_identity();
  features::SoundSummary s;
  size_t frames = 0;
  if (sound_measure(SOUND_SAMPLE_MS, &s, &frames)) {
    Serial.printf("sound avg %.1f  background %.1f  peak %.1f dBFS  std %.1f dB  (%u frames)\n",
                  s.avg_dbfs, s.background_dbfs, s.peak_dbfs, s.std_db,
                  static_cast<unsigned>(frames));
  } else {
    Serial.println("sound: microphone failed to start or read");
  }
  delay(DEV_CYCLE_PAUSE_MS);
}
