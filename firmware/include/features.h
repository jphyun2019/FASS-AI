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

// Signal-strength bins (ble.rssi_edges / rssi_counts). Edges are strongest
// first; there is one more bin than edges: counts[0] is at or above edges[0],
// counts[i] is at or above edges[i] and below edges[i-1], and counts[n] is
// below edges[n-1]. The counts add up to t.size().
constexpr size_t kMaxRssiEdges = 16;
constexpr size_t kMaxRssiBins = kMaxRssiEdges + 1;
void rssi_histogram(const AddressTable& t, const int* edges, size_t n_edges, uint16_t* counts);

// Why the board started this wake (sys.boot).
enum class Boot : uint8_t { Power, Sleep, Brownout, Crash };
const char* boot_name(Boot b);  // "power", "sleep", "brownout", "crash"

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
  const int* rssi_edges;
  size_t rssi_edge_count;
  const uint16_t* rssi_counts;  // rssi_edge_count + 1 entries
  Boot boot;
  uint32_t dropped;
};

// Writes the section 5 payload as compact JSON. Sound values are rounded to
// 0.1 dB; a value that is not a finite number becomes kFloorDbfs (std_db: 0)
// so the JSON stays valid. Returns the length, or 0 if it does not fit.
size_t format_payload(const Reading& r, char* out, size_t len);

// One reading kept across deep sleep until it is uploaded (section 4.4).
// Holds no pointers, so it stays valid in RTC memory.
struct StoredReading {
  uint32_t seq;
  int64_t taken_us;  // RTC clock when taken; keeps running through deep sleep
  uint32_t awake_ms;
  uint32_t upload_failures;
  BleCounts ble;
  SoundSummary sound;
  uint16_t rssi_counts[kMaxRssiBins];
  Boot boot;
  uint32_t dropped;  // RetryBuffer::dropped when this reading was taken
};

constexpr size_t kRetrySlots = 8;

// Ring buffer of readings waiting to upload, oldest first. Plain data with
// no constructor: it lives in RTC memory and must not be reset on wake.
// A zeroed buffer is empty.
struct RetryBuffer {
  StoredReading items[kRetrySlots];
  uint8_t head;   // index of the oldest reading
  uint8_t count;
  uint32_t dropped;  // readings pushed out by newer ones while full

  // Adds a reading; when full, the oldest is dropped to make room.
  void push(const StoredReading& r);
  const StoredReading& oldest() const { return items[head]; }
  StoredReading& newest() { return items[(head + count - 1) % kRetrySlots]; }  // count > 0
  void pop_oldest();  // no-op when empty
  bool empty() const { return count == 0; }
};

// Whole seconds between taken_us and now_us, rounded to nearest; 0 if the
// clock went backwards (power loss resets it).
uint32_t age_seconds(int64_t taken_us, int64_t now_us);

}  // namespace features
