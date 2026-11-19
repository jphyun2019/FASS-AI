// Step 4 battery check (docs/design.md sections 2.2 and 4.6).
// Does the battery module keep the board powered through deep sleep?
//
// Every power-up or reset starts a new run. Every SLEEP_TEST_S the board
// wakes, blinks once, saves the run's wake count to flash, and sleeps again.
// On power-up it flashes the LED for 15 seconds and prints the wake count of
// the last few runs, newest first. Each run is one entry, so a battery run
// that never woke shows as 0 instead of repeating an older run's count.
#include <Arduino.h>
#include <Preferences.h>
#include <esp_sleep.h>

#include "config.h"

constexpr int kRuns = 6;

RTC_DATA_ATTR static uint32_t wakes = 0;  // survives deep sleep, not power loss

static void led(bool on) { digitalWrite(LED_PIN, on ? LOW : HIGH); }

void setup() {
  Serial.begin(115200);
  pinMode(LED_PIN, OUTPUT);
  Preferences prefs;
  prefs.begin("sleeptest", false);
  uint32_t runs[kRuns] = {0};
  prefs.getBytes("runs", runs, sizeof(runs));

  if (esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_TIMER) {
    runs[0] = ++wakes;
    prefs.putBytes("runs", runs, sizeof(runs));
    led(true); delay(100); led(false);
  } else {
    wakes = 0;
    for (int i = kRuns - 1; i > 0; i--) runs[i] = runs[i - 1];
    runs[0] = 0;
    prefs.putBytes("runs", runs, sizeof(runs));
    for (int t = 0; t < 15; t++) {
      led(t % 2 == 0);
      Serial.printf("power-up. wakes per run, newest first: this run 0 | earlier runs:");
      for (int i = 1; i < kRuns; i++) Serial.printf(" %u", static_cast<unsigned>(runs[i]));
      Serial.printf("  (1 wake = about %u s powered)\n", static_cast<unsigned>(SLEEP_TEST_S));
      delay(1000);
    }
    led(false);
  }
  prefs.end();
  Serial.printf("wake %u, sleeping %u s\n", static_cast<unsigned>(wakes),
                static_cast<unsigned>(SLEEP_TEST_S));
  Serial.flush();
  esp_sleep_enable_timer_wakeup(static_cast<uint64_t>(SLEEP_TEST_S) * 1000000ULL);
  esp_deep_sleep_start();
}

void loop() {}
