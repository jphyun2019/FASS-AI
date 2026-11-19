// Host unit tests for src/features.cpp. Run: pio test -e native
#include <unity.h>

#include <cmath>
#include <vector>

#include "features.h"

using features::frame_dbfs;
using features::kFloorDbfs;
using features::summarize_levels;

void setUp() {}
void tearDown() {}

static std::vector<int16_t> square(int amplitude, int offset, size_t n) {
  std::vector<int16_t> v(n);
  for (size_t i = 0; i < n; i++) v[i] = static_cast<int16_t>((i % 2 ? amplitude : -amplitude) + offset);
  return v;
}

static void test_silence_is_floor() {
  std::vector<int16_t> zeros(2000, 0);
  TEST_ASSERT_EQUAL_FLOAT(kFloorDbfs, frame_dbfs(zeros.data(), zeros.size()));
  TEST_ASSERT_EQUAL_FLOAT(kFloorDbfs, frame_dbfs(nullptr, 0));
}

static void test_full_scale_square_is_zero_dbfs() {
  auto v = square(32767, 0, 2000);
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.0f, frame_dbfs(v.data(), v.size()));
}

static void test_half_amplitude_is_minus_6_db() {
  auto v = square(16384, 0, 2000);
  TEST_ASSERT_FLOAT_WITHIN(0.01f, -6.02f, frame_dbfs(v.data(), v.size()));
}

static void test_full_scale_sine_is_minus_3_db() {
  std::vector<int16_t> v(2000);
  for (size_t i = 0; i < v.size(); i++)
    v[i] = static_cast<int16_t>(std::lround(32767 * std::sin(2 * M_PI * 1000 * i / 16000.0)));
  TEST_ASSERT_FLOAT_WITHIN(0.02f, -3.01f, frame_dbfs(v.data(), v.size()));
}

static void test_dc_offset_is_removed() {
  auto plain = square(1000, 0, 2000);
  auto shifted = square(1000, 5000, 2000);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, frame_dbfs(plain.data(), plain.size()),
                           frame_dbfs(shifted.data(), shifted.size()));
  std::vector<int16_t> constant(2000, 1234);
  TEST_ASSERT_EQUAL_FLOAT(kFloorDbfs, frame_dbfs(constant.data(), constant.size()));
}

static void test_tiny_signal_is_clamped_to_floor() {
  std::vector<int16_t> v(1000, 0);
  v[0] = 1;  // RMS about -120.3 dBFS, below the floor
  TEST_ASSERT_EQUAL_FLOAT(kFloorDbfs, frame_dbfs(v.data(), v.size()));
}

static void test_summary_of_no_frames() {
  auto s = summarize_levels(nullptr, 0, 10);
  TEST_ASSERT_EQUAL_FLOAT(kFloorDbfs, s.avg_dbfs);
  TEST_ASSERT_EQUAL_FLOAT(kFloorDbfs, s.background_dbfs);
  TEST_ASSERT_EQUAL_FLOAT(kFloorDbfs, s.peak_dbfs);
  TEST_ASSERT_EQUAL_FLOAT(0.0f, s.std_db);
}

static void test_summary_of_constant_levels() {
  std::vector<float> levels(80, -40.0f);
  auto s = summarize_levels(levels.data(), levels.size(), 10);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, -40.0f, s.avg_dbfs);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, -40.0f, s.background_dbfs);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, -40.0f, s.peak_dbfs);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.0f, s.std_db);
}

static void test_average_is_energy_not_arithmetic() {
  float levels[] = {-40.0f, -60.0f};
  auto s = summarize_levels(levels, 2, 10);
  // 10 log10((1e-4 + 1e-6) / 2) = -42.97, not the arithmetic -50
  TEST_ASSERT_FLOAT_WITHIN(0.01f, -42.97f, s.avg_dbfs);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, -40.0f, s.peak_dbfs);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, -60.0f, s.background_dbfs);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 10.0f, s.std_db);
}

static void test_one_loud_frame_raises_peak_not_background() {
  std::vector<float> levels(80, -50.0f);
  levels[37] = -10.0f;  // a clap
  auto s = summarize_levels(levels.data(), levels.size(), 10);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, -10.0f, s.peak_dbfs);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, -50.0f, s.background_dbfs);
  TEST_ASSERT_TRUE(s.avg_dbfs > -50.0f);
  TEST_ASSERT_TRUE(s.std_db > 0.0f);
}

static void test_background_is_10th_percentile_nearest_rank() {
  // 80 frames at -1, -2, ..., -80 in shuffled order. The 10th percentile
  // is the 8th quietest frame: -73.
  std::vector<float> levels;
  for (int i = 0; i < 80; i++) levels.push_back(-static_cast<float>((i * 37) % 80 + 1));
  auto s = summarize_levels(levels.data(), levels.size(), 10);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, -73.0f, s.background_dbfs);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, -1.0f, s.peak_dbfs);
}

static void test_percentile_exact_ranks() {
  float ten[] = {10, 9, 8, 7, 6, 5, 4, 3, 2, 1};
  TEST_ASSERT_EQUAL_FLOAT(1.0f, features::percentile(ten, 10, 10));
  float twenty[20];
  for (int i = 0; i < 20; i++) twenty[i] = static_cast<float>(20 - i);
  TEST_ASSERT_EQUAL_FLOAT(2.0f, features::percentile(twenty, 20, 10));
  TEST_ASSERT_EQUAL_FLOAT(20.0f, features::percentile(twenty, 20, 100));
  float one[] = {-33.0f};
  TEST_ASSERT_EQUAL_FLOAT(-33.0f, features::percentile(one, 1, 10));
}

static void test_device_id_uses_last_three_bytes() {
  const uint8_t mac[6] = {0x34, 0x85, 0x18, 0xA1, 0xB2, 0xC3};
  char id[12];
  features::format_device_id(mac, id);
  TEST_ASSERT_EQUAL_STRING("xiao-a1b2c3", id);
}

int main() {
  UNITY_BEGIN();
  RUN_TEST(test_silence_is_floor);
  RUN_TEST(test_full_scale_square_is_zero_dbfs);
  RUN_TEST(test_half_amplitude_is_minus_6_db);
  RUN_TEST(test_full_scale_sine_is_minus_3_db);
  RUN_TEST(test_dc_offset_is_removed);
  RUN_TEST(test_tiny_signal_is_clamped_to_floor);
  RUN_TEST(test_summary_of_no_frames);
  RUN_TEST(test_summary_of_constant_levels);
  RUN_TEST(test_average_is_energy_not_arithmetic);
  RUN_TEST(test_one_loud_frame_raises_peak_not_background);
  RUN_TEST(test_background_is_10th_percentile_nearest_rank);
  RUN_TEST(test_percentile_exact_ranks);
  RUN_TEST(test_device_id_uses_last_three_bytes);
  return UNITY_END();
}
