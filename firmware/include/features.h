// Pure math with no hardware calls, unit-tested on the host (test/).
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace features {

// Level reported for a silent frame, and the floor for any frame.
constexpr float kFloorDbfs = -120.0f;

// RMS level of one frame of 16-bit samples in dB relative to full scale.
// The frame's mean (DC offset) is removed first. A full-scale square wave
// reads 0 dBFS and a full-scale sine reads about -3 dBFS.
float frame_dbfs(const int16_t* samples, size_t n);

struct SoundSummary {
  float avg_dbfs;        // energy average of the frame levels
  float background_dbfs; // 10th percentile frame level
  float peak_dbfs;       // loudest frame level
  float std_db;          // standard deviation of frame levels in dB
};

// Nearest-rank percentile (0 < p <= 100). Reorders values. n must be > 0.
float percentile(float* values, size_t n, float p);

// Reduces per-frame levels to the payload's sound fields. Reorders levels.
// With n == 0 every level field is kFloorDbfs and std_db is 0.
SoundSummary summarize_levels(float* levels, size_t n, float background_percentile);

// One Bluetooth address seen during a scan. Lives only in RAM (section 2.1).
struct BleSeen {
  uint8_t addr[6];
  bool random;
  int8_t best_rssi;
};

struct BleCounts {
  uint16_t total;        // unique addresses
  uint16_t strong;       // best RSSI at or above the threshold
  uint16_t random_addr;  // random-type addresses
  bool overflow;         // the table filled and later addresses were dropped
};

// Fixed-size table of unique addresses for one scan. The caller owns the
// storage. An address and its random flag together identify an entry; each
// entry keeps its strongest RSSI. Nothing here prints or exposes an address.
class AddressTable {
 public:
  AddressTable(BleSeen* slots, size_t capacity) : slots_(slots), capacity_(capacity) {}

  // RSSI above +20 dBm (127 means "not available" in BLE) counts as weakest.
  void add(const uint8_t addr[6], bool random, int rssi);
  BleCounts counts(int rssi_threshold) const;
  uint16_t count_at_or_above(int rssi) const;
  size_t size() const { return size_; }
  // Zeroes every slot, so no address remains in memory, and resets counts.
  void wipe();

 private:
  BleSeen* slots_;
  size_t capacity_;
  size_t size_ = 0;
  bool overflow_ = false;
};

// "xiao-" plus the last 6 hex digits of the MAC, lowercase. out needs 12 bytes.
void format_device_id(const uint8_t mac[6], char out[12]);

// Everything one upload carries (docs/design.md section 5).
struct Reading {
  const char* device_id;
  const char* fw;
  uint32_t seq;
  uint32_t age_s;
  uint32_t interval_s;
  uint32_t scan_ms;
  BleCounts ble;
  int rssi_threshold;
  uint32_t sample_ms;
  SoundSummary sound;
  int wifi_rssi;
  uint32_t awake_ms;
  uint32_t upload_failures;
};

// Writes the section 5 payload as compact JSON. Sound values are rounded to
// 0.1 dB; a value that is not a finite number becomes kFloorDbfs (std_db: 0)
// so the JSON stays valid. Returns the length, or 0 if it does not fit.
size_t format_payload(const Reading& r, char* out, size_t len);

}  // namespace features
