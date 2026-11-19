#include "features.h"

#include <algorithm>
#include <cmath>
#include <cstdio>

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

void format_device_id(const uint8_t mac[6], char out[12]) {
  std::snprintf(out, 12, "xiao-%02x%02x%02x", mac[3], mac[4], mac[5]);
}

}  // namespace features
