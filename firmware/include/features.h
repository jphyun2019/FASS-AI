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

// "xiao-" plus the last 6 hex digits of the MAC, lowercase. out needs 12 bytes.
void format_device_id(const uint8_t mac[6], char out[12]);

}  // namespace features
