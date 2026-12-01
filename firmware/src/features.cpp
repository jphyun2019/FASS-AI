#include "features.h"

#include <algorithm>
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

size_t format_payload(const Reading& r, char* out, size_t len) {
  const int n = std::snprintf(
      out, len,
      "{\"device_id\":\"%s\",\"fw\":\"%s\",\"seq\":%lu,\"age_s\":%lu,\"interval_s\":%lu,"
      "\"ble\":{\"scan_ms\":%lu,\"total\":%u,\"strong\":%u,\"random_addr\":%u,"
      "\"rssi_threshold\":%d,\"overflow\":%s},"
      "\"sound\":{\"sample_ms\":%lu,\"avg_dbfs\":%.1f,\"background_dbfs\":%.1f,"
      "\"peak_dbfs\":%.1f,\"std_db\":%.1f},"
      "\"sys\":{\"wifi_rssi\":%d,\"awake_ms\":%lu,\"upload_failures\":%lu}}",
      r.device_id, r.fw, static_cast<unsigned long>(r.seq), static_cast<unsigned long>(r.age_s),
      static_cast<unsigned long>(r.interval_s), static_cast<unsigned long>(r.scan_ms),
      static_cast<unsigned>(r.ble.total), static_cast<unsigned>(r.ble.strong),
      static_cast<unsigned>(r.ble.random_addr), r.rssi_threshold,
      r.ble.overflow ? "true" : "false", static_cast<unsigned long>(r.sample_ms),
      static_cast<double>(finite_or(r.sound.avg_dbfs, kFloorDbfs)),
      static_cast<double>(finite_or(r.sound.background_dbfs, kFloorDbfs)),
      static_cast<double>(finite_or(r.sound.peak_dbfs, kFloorDbfs)),
      static_cast<double>(finite_or(r.sound.std_db, 0.0f)), r.wifi_rssi,
      static_cast<unsigned long>(r.awake_ms), static_cast<unsigned long>(r.upload_failures));
  if (n < 0 || static_cast<size_t>(n) >= len) return 0;
  return static_cast<size_t>(n);
}

}  // namespace features
