// Firmware settings. Every interval, duration, and threshold lives here
// (CLAUDE.md). Values follow docs/design.md section 4.
#pragma once

#include <stdint.h>

#define FW_VERSION "0.1.0"

// Wake cycle (section 4.1)
constexpr uint32_t INTERVAL_S = 300;

// BLE scan (section 4.2)
constexpr uint32_t BLE_SCAN_MS = 10000;
constexpr int RSSI_THRESHOLD_DBM = -70;      // "strong" means at or above this
constexpr uint16_t BLE_TABLE_SIZE = 1000;    // unique addresses per scan; must match backend schema.py
constexpr uint16_t BLE_SCAN_INTERVAL_MS = 100;
constexpr uint16_t BLE_SCAN_WINDOW_MS = 100; // window = interval: listen continuously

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

// Upload (section 4.4). Network and API key live in the git-ignored secrets.h.
constexpr uint32_t WIFI_CONNECT_TIMEOUT_MS = 8000;
constexpr uint32_t HTTP_TIMEOUT_MS = 8000;

// Board
constexpr int LED_PIN = 21; // user LED, lit when the pin is LOW

// Development build: one reading every DEV_INTERVAL_S, with a plain delay
// instead of deep sleep. Uploads report this as interval_s.
constexpr uint32_t DEV_INTERVAL_S = 60;
// Signal-strength bucket edges for the dev build's bar graph, strongest first
constexpr int DEV_RSSI_LEVELS[] = {-50, -60, -70, -80, -90};
constexpr int DEV_BAR_WIDTH = 40;  // characters in the longest bar

// Step 4 battery check (src/sleep_test.cpp)
constexpr uint32_t SLEEP_TEST_S = 60;
