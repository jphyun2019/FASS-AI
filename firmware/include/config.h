// Firmware settings. Every interval, duration, and threshold lives here
// (CLAUDE.md). Values follow docs/design.md section 4.
#pragma once

#include <stdint.h>

#define FW_VERSION "0.1.0"

// Wake cycle (section 4.1)
constexpr uint32_t INTERVAL_S = 300;

// BLE scan (section 4.2), used from step 5
constexpr uint32_t BLE_SCAN_MS = 10000;
constexpr int RSSI_THRESHOLD_DBM = -70;
constexpr uint16_t BLE_TABLE_SIZE = 500;

// Sound (section 4.3). Onboard PDM mic on the XIAO ESP32S3 Sense.
constexpr int MIC_CLK_PIN = 42;
constexpr int MIC_DATA_PIN = 41;
constexpr uint32_t MIC_SAMPLE_RATE_HZ = 16000;
constexpr uint32_t MIC_DISCARD_MS = 300;    // dropped after mic start
constexpr uint32_t SOUND_SAMPLE_MS = 10000; // measured window after discard
constexpr uint32_t SOUND_FRAME_MS = 125;    // one dBFS level per frame
constexpr uint32_t SOUND_FRAME_SAMPLES = MIC_SAMPLE_RATE_HZ * SOUND_FRAME_MS / 1000;
constexpr uint32_t SOUND_MAX_FRAMES = SOUND_SAMPLE_MS / SOUND_FRAME_MS;
constexpr float SOUND_BACKGROUND_PERCENTILE = 10.0f;

// Board
constexpr int LED_PIN = 21; // user LED, lit when the pin is LOW

// Development build: pause between readings instead of deep sleep
constexpr uint32_t DEV_CYCLE_PAUSE_MS = 2000;

// Step 4 battery check (src/sleep_test.cpp)
constexpr uint32_t SLEEP_TEST_S = 60;
