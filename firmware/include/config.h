// Firmware settings. Every interval, duration, and threshold lives here
// (CLAUDE.md). Values follow docs/design.md section 4.
#pragma once

#include <stdint.h>

#define FW_VERSION "0.2.0"

// Wake cycle (section 4.1)
#ifdef RETRY_TEST
// Retry test build (env:retrytest): a short interval, and the first uploads
// are treated as failed so they go to the retry buffer (section 4.4).
constexpr uint32_t INTERVAL_S = 60;
constexpr uint32_t TEST_FAILED_UPLOADS = 3;
#else
constexpr uint32_t INTERVAL_S = 300;  // was 120 on Dec 1, 2026; design.md 4.6 has the battery results
constexpr uint32_t TEST_FAILED_UPLOADS = 0;
#endif

// BLE scan (section 4.2)
constexpr uint32_t BLE_SCAN_MS = 10000;
constexpr int RSSI_THRESHOLD_DBM = -70;      // "strong" means at or above this
constexpr uint16_t BLE_TABLE_SIZE = 1000;    // unique addresses per scan; must match backend schema.py
constexpr uint16_t BLE_SCAN_INTERVAL_MS = 100;
constexpr uint16_t BLE_SCAN_WINDOW_MS = 100; // window = interval: listen continuously
// Signal-strength bins sent as ble.rssi_edges / rssi_counts, strongest first.
// 5 dB steps; RSSI_THRESHOLD_DBM should be one of these edges so the server
// can cross-check `strong`.
constexpr int RSSI_BIN_EDGES[] = {-40, -45, -50, -55, -60, -65, -70, -75, -80, -85, -90, -95, -100};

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
// Raised from 8 s on Dec 1, 2026: a first join to DukeOpen took over 8 s.
constexpr uint32_t WIFI_CONNECT_TIMEOUT_MS = 12000;
constexpr uint32_t HTTP_TIMEOUT_MS = 8000;
// Unsent readings are kept in RTC memory: features::kRetrySlots (8).

// Board
constexpr int LED_PIN = 21; // user LED, lit when the pin is LOW

// Development build: one reading every DEV_INTERVAL_S, with a plain delay
// instead of deep sleep. Uploads report this as interval_s.
constexpr uint32_t DEV_INTERVAL_S = 60;
constexpr int DEV_BAR_WIDTH = 40;  // characters in the longest bar of the signal graph

// Step 4 battery check (src/sleep_test.cpp)
constexpr uint32_t SLEEP_TEST_S = 60;
