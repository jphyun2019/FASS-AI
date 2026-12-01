#include "features.h"

#include <algorithm>
#include <cstdarg>
#include <cmath>
#include <cstdio>
#include <cstring>

namespace features {

float frame_dbfs(const int16_t* samples, size_t n) {
  if (n == 0) return kFloorDbfs;
  double sum = 0;
  for (size_t i = 0; i < n; i++) sum += samples[i];
  const double mean = sum / n;
  double sq = 0;
  for (size_t i = 0; i < n; i++) {
    const double d = samples[i] - mean;
    sq += d * d;
  }
  const double rms = std::sqrt(sq / n);
  if (rms <= 0) return kFloorDbfs;
  const double db = 20.0 * std::log10(rms / 32768.0);
  return static_cast<float>(std::max(db, static_cast<double>(kFloorDbfs)));
}

float percentile(float* values, size_t n, float p) {
  // Nearest rank: the smallest value with at least p% of values at or below it.
  // The small epsilon keeps float error from pushing an exact rank up by one.
  size_t rank = static_cast<size_t>(std::ceil(static_cast<double>(p) * n / 100.0 - 1e-9));
  rank = std::min(std::max(rank, static_cast<size_t>(1)), n);
  std::nth_element(values, values + rank - 1, values + n);
  return values[rank - 1];
}

SoundSummary summarize_levels(float* levels, size_t n, float background_percentile) {
  if (n == 0) return {kFloorDbfs, kFloorDbfs, kFloorDbfs, 0.0f};
  double energy = 0, sum = 0;
  float peak = levels[0];
  for (size_t i = 0; i < n; i++) {
    energy += std::pow(10.0, levels[i] / 10.0);
    sum += levels[i];
    peak = std::max(peak, levels[i]);
  }
  const double mean = sum / n;
  double var = 0;
  for (size_t i = 0; i < n; i++) var += (levels[i] - mean) * (levels[i] - mean);

  SoundSummary s;
  s.avg_dbfs = static_cast<float>(10.0 * std::log10(energy / n));
  s.peak_dbfs = peak;
  s.std_db = static_cast<float>(std::sqrt(var / n));
  s.background_dbfs = percentile(levels, n, background_percentile);
  return s;
}

void AddressTable::add(const uint8_t addr[6], bool random, int rssi) {
  if (rssi > 20) rssi = -128;
  const int8_t r = static_cast<int8_t>(std::max(rssi, -128));
  for (size_t i = 0; i < size_; i++) {
    BleSeen& e = slots_[i];
    if (e.random == random && std::memcmp(e.addr, addr, 6) == 0) {
      if (r > e.best_rssi) e.best_rssi = r;
      return;
    }
  }
  if (size_ >= capacity_) {
    overflow_ = true;
    return;
  }
  BleSeen& e = slots_[size_++];
  std::memcpy(e.addr, addr, 6);
  e.random = random;
  e.best_rssi = r;
}

BleCounts AddressTable::counts(int rssi_threshold) const {
  BleCounts c{static_cast<uint16_t>(size_), 0, 0, overflow_};
  for (size_t i = 0; i < size_; i++) {
    if (slots_[i].best_rssi >= rssi_threshold) c.strong++;
    if (slots_[i].random) c.random_addr++;
  }
  return c;
}

uint16_t AddressTable::count_at_or_above(int rssi) const {
  uint16_t n = 0;
  for (size_t i = 0; i < size_; i++)
    if (slots_[i].best_rssi >= rssi) n++;
  return n;
}

void AddressTable::wipe() {
  std::memset(static_cast<void*>(slots_), 0, capacity_ * sizeof(BleSeen));
  size_ = 0;
  overflow_ = false;
}

void format_device_id(const uint8_t mac[6], char out[12]) {
  std::snprintf(out, 12, "xiao-%02x%02x%02x", mac[3], mac[4], mac[5]);
}

static float finite_or(float v, float fallback) { return std::isfinite(v) ? v : fallback; }

void rssi_histogram(const AddressTable& t, const int* edges, size_t n_edges, uint16_t* counts) {
  uint16_t above = 0;
  for (size_t i = 0; i < n_edges; i++) {
    const uint16_t at_or_above = t.count_at_or_above(edges[i]);
    counts[i] = at_or_above - above;
    above = at_or_above;
  }
  counts[n_edges] = static_cast<uint16_t>(t.size()) - above;
}

const char* boot_name(Boot b) {
  switch (b) {
    case Boot::Sleep: return "sleep";
    case Boot::Brownout: return "brownout";
    case Boot::Crash: return "crash";
    case Boot::Power: break;
  }
  return "power";
}

namespace {

// Appends to a fixed buffer; remembers if anything did not fit.
struct Writer {
  char* out;
  size_t len;
  size_t used = 0;
  bool ok = true;

  void put(const char* fmt, ...) __attribute__((format(printf, 2, 3))) {
    if (!ok) return;
    va_list args;
    va_start(args, fmt);
    const int n = std::vsnprintf(out + used, len - used, fmt, args);
    va_end(args);
    if (n < 0 || static_cast<size_t>(n) >= len - used) {
      ok = false;
      return;
    }
    used += static_cast<size_t>(n);
  }

  template <typename T>
  void put_array(const T* values, size_t n) {
    put("[");
    for (size_t i = 0; i < n; i++) put(i ? ",%ld" : "%ld", static_cast<long>(values[i]));
    put("]");
  }
};

}  // namespace

size_t format_payload(const Reading& r, char* out, size_t len) {
  if (len == 0) return 0;
  Writer w{out, len};
  w.put("{\"device_id\":\"%s\",\"fw\":\"%s\",\"seq\":%lu,\"age_s\":%lu,\"interval_s\":%lu,",
        r.device_id, r.fw, static_cast<unsigned long>(r.seq), static_cast<unsigned long>(r.age_s),
        static_cast<unsigned long>(r.interval_s));
  w.put("\"ble\":{\"scan_ms\":%lu,\"total\":%u,\"strong\":%u,\"random_addr\":%u,"
        "\"rssi_threshold\":%d,\"overflow\":%s,\"rssi_edges\":",
        static_cast<unsigned long>(r.scan_ms), static_cast<unsigned>(r.ble.total),
        static_cast<unsigned>(r.ble.strong), static_cast<unsigned>(r.ble.random_addr),
        r.rssi_threshold, r.ble.overflow ? "true" : "false");
  w.put_array(r.rssi_edges, r.rssi_edge_count);
  w.put(",\"rssi_counts\":");
  w.put_array(r.rssi_counts, r.rssi_edge_count + 1);
  w.put("},\"sound\":{\"sample_ms\":%lu,\"avg_dbfs\":%.1f,\"background_dbfs\":%.1f,"
        "\"peak_dbfs\":%.1f,\"std_db\":%.1f},",
        static_cast<unsigned long>(r.sample_ms),
        static_cast<double>(finite_or(r.sound.avg_dbfs, kFloorDbfs)),
        static_cast<double>(finite_or(r.sound.background_dbfs, kFloorDbfs)),
        static_cast<double>(finite_or(r.sound.peak_dbfs, kFloorDbfs)),
        static_cast<double>(finite_or(r.sound.std_db, 0.0f)));
  w.put("\"sys\":{\"wifi_rssi\":%d,\"awake_ms\":%lu,\"upload_failures\":%lu,"
        "\"boot\":\"%s\",\"dropped\":%lu}}",
        r.wifi_rssi, static_cast<unsigned long>(r.awake_ms),
        static_cast<unsigned long>(r.upload_failures), boot_name(r.boot),
        static_cast<unsigned long>(r.dropped));
  if (!w.ok) {
    out[0] = '\0';
    return 0;
  }
  return w.used;
}

void RetryBuffer::push(const StoredReading& r) {
  if (count == kRetrySlots) {
    pop_oldest();
    dropped++;
  }
  items[(head + count) % kRetrySlots] = r;
  count++;
}

void RetryBuffer::pop_oldest() {
  if (count == 0) return;
  head = static_cast<uint8_t>((head + 1) % kRetrySlots);
  count--;
}

uint32_t age_seconds(int64_t taken_us, int64_t now_us) {
  if (now_us <= taken_us) return 0;
  return static_cast<uint32_t>((now_us - taken_us + 500000) / 1000000);
}

}  // namespace features
