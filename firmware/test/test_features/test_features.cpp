// Host unit tests for src/features.cpp. Run: pio test -e native
#include <unity.h>

#include <cmath>
#include <cstring>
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

// ---- AddressTable ----

using features::AddressTable;
using features::BleSeen;

static const uint8_t A[6] = {1, 2, 3, 4, 5, 6};
static const uint8_t B[6] = {6, 5, 4, 3, 2, 1};
static const uint8_t C[6] = {9, 9, 9, 9, 9, 9};
static const uint8_t D[6] = {7, 7, 7, 7, 7, 7};

static void test_empty_table_counts_zero() {
  BleSeen slots[4];
  AddressTable t(slots, 4);
  t.wipe();
  auto c = t.counts(-70);
  TEST_ASSERT_EQUAL_UINT16(0, c.total);
  TEST_ASSERT_EQUAL_UINT16(0, c.strong);
  TEST_ASSERT_EQUAL_UINT16(0, c.random_addr);
  TEST_ASSERT_FALSE(c.overflow);
}

static void test_duplicates_count_once_with_strongest_rssi() {
  BleSeen slots[4];
  AddressTable t(slots, 4);
  t.add(A, true, -80);
  t.add(A, true, -60);
  t.add(A, true, -75);
  auto c = t.counts(-70);
  TEST_ASSERT_EQUAL_UINT16(1, c.total);
  TEST_ASSERT_EQUAL_UINT16(1, c.strong);
  TEST_ASSERT_EQUAL_UINT16(0, t.count_at_or_above(-59));
}

static void test_random_flag_is_part_of_identity() {
  BleSeen slots[4];
  AddressTable t(slots, 4);
  t.add(A, true, -50);
  t.add(A, false, -50);
  t.add(B, false, -50);
  auto c = t.counts(-70);
  TEST_ASSERT_EQUAL_UINT16(3, c.total);
  TEST_ASSERT_EQUAL_UINT16(1, c.random_addr);
}

static void test_threshold_is_inclusive() {
  BleSeen slots[4];
  AddressTable t(slots, 4);
  t.add(A, false, -70);
  t.add(B, false, -71);
  TEST_ASSERT_EQUAL_UINT16(1, t.counts(-70).strong);
  TEST_ASSERT_EQUAL_UINT16(2, t.count_at_or_above(-71));
  TEST_ASSERT_EQUAL_UINT16(0, t.count_at_or_above(-69));
}

static void test_full_table_sets_overflow_only_for_new_addresses() {
  BleSeen slots[3];
  AddressTable t(slots, 3);
  t.add(A, false, -50);
  t.add(B, false, -50);
  t.add(C, false, -50);
  t.add(A, false, -40);  // already present: not an overflow
  TEST_ASSERT_FALSE(t.counts(-70).overflow);
  t.add(D, false, -50);  // new and no room
  auto c = t.counts(-70);
  TEST_ASSERT_EQUAL_UINT16(3, c.total);
  TEST_ASSERT_TRUE(c.overflow);
  TEST_ASSERT_EQUAL_UINT16(1, t.count_at_or_above(-40));
}

static void test_unavailable_rssi_counts_as_weakest() {
  BleSeen slots[4];
  AddressTable t(slots, 4);
  t.add(A, false, 127);  // BLE "RSSI not available"
  auto c = t.counts(-70);
  TEST_ASSERT_EQUAL_UINT16(1, c.total);
  TEST_ASSERT_EQUAL_UINT16(0, c.strong);
  t.add(A, false, -65);  // a real reading later replaces it
  TEST_ASSERT_EQUAL_UINT16(1, t.counts(-70).strong);
}

static void test_wipe_zeroes_every_slot() {
  BleSeen slots[3];
  AddressTable t(slots, 3);
  t.add(A, true, -50);
  t.add(B, false, -60);
  t.add(C, true, -70);
  t.add(D, true, -70);
  t.wipe();
  const uint8_t* bytes = reinterpret_cast<const uint8_t*>(slots);
  for (size_t i = 0; i < sizeof(slots); i++) TEST_ASSERT_EQUAL_UINT8(0, bytes[i]);
  auto c = t.counts(-70);
  TEST_ASSERT_EQUAL_UINT16(0, c.total);
  TEST_ASSERT_FALSE(c.overflow);
  TEST_ASSERT_EQUAL_size_t(0, t.size());
}

// The sample payload from docs/sample_payload.json, compact.
static const char kSampleJson[] =
    "{\"device_id\":\"xiao-a1b2c3\",\"fw\":\"0.2.0\",\"seq\":1234,\"age_s\":0,\"interval_s\":300,"
    "\"ble\":{\"scan_ms\":10000,\"total\":42,\"strong\":11,\"random_addr\":35,"
    "\"rssi_threshold\":-70,\"overflow\":false,"
    "\"rssi_edges\":[-40,-45,-50,-55,-60,-65,-70,-75,-80,-85,-90,-95,-100],"
    "\"rssi_counts\":[0,1,2,1,2,2,3,4,5,6,5,4,5,2]},"
    "\"sound\":{\"sample_ms\":10000,\"avg_dbfs\":-41.2,\"background_dbfs\":-47.5,"
    "\"peak_dbfs\":-22.1,\"std_db\":3.4},"
    "\"sys\":{\"wifi_rssi\":-61,\"awake_ms\":14800,\"upload_failures\":0,"
    "\"boot\":\"sleep\",\"dropped\":0}}";

static const int kEdges[] = {-40, -45, -50, -55, -60, -65, -70, -75, -80, -85, -90, -95, -100};
static const uint16_t kCounts[] = {0, 1, 2, 1, 2, 2, 3, 4, 5, 6, 5, 4, 5, 2};

static features::Reading sample_reading() {
  features::Reading r{};
  r.device_id = "xiao-a1b2c3";
  r.fw = "0.2.0";
  r.seq = 1234;
  r.age_s = 0;
  r.interval_s = 300;
  r.scan_ms = 10000;
  r.ble = {42, 11, 35, false};
  r.rssi_threshold = -70;
  r.sample_ms = 10000;
  r.sound = {-41.2f, -47.5f, -22.1f, 3.4f};
  r.wifi_rssi = -61;
  r.awake_ms = 14800;
  r.upload_failures = 0;
  r.rssi_edges = kEdges;
  r.rssi_edge_count = sizeof(kEdges) / sizeof(kEdges[0]);
  r.rssi_counts = kCounts;
  r.boot = features::Boot::Sleep;
  r.dropped = 0;
  return r;
}

static void test_payload_matches_sample() {
  char out[640];
  const size_t n = features::format_payload(sample_reading(), out, sizeof(out));
  TEST_ASSERT_EQUAL_STRING(kSampleJson, out);
  TEST_ASSERT_EQUAL_size_t(strlen(kSampleJson), n);
}

static void test_payload_overflow_and_rounding() {
  features::Reading r = sample_reading();
  r.ble.overflow = true;
  r.sound.avg_dbfs = -41.26f;
  r.sound.std_db = 0.04f;
  char out[640];
  TEST_ASSERT_TRUE(features::format_payload(r, out, sizeof(out)) > 0);
  TEST_ASSERT_NOT_NULL(strstr(out, "\"overflow\":true"));
  TEST_ASSERT_NOT_NULL(strstr(out, "\"avg_dbfs\":-41.3,"));
  TEST_ASSERT_NOT_NULL(strstr(out, "\"std_db\":0.0}"));
}

static void test_payload_non_finite_sound_stays_valid_json() {
  features::Reading r = sample_reading();
  r.sound.avg_dbfs = NAN;
  r.sound.peak_dbfs = -INFINITY;
  r.sound.std_db = NAN;
  char out[640];
  TEST_ASSERT_TRUE(features::format_payload(r, out, sizeof(out)) > 0);
  TEST_ASSERT_NOT_NULL(strstr(out, "\"avg_dbfs\":-120.0,"));
  TEST_ASSERT_NOT_NULL(strstr(out, "\"peak_dbfs\":-120.0,"));
  TEST_ASSERT_NOT_NULL(strstr(out, "\"std_db\":0.0}"));
  TEST_ASSERT_NULL(strstr(out, "nan"));
  TEST_ASSERT_NULL(strstr(out, "inf"));
}

static void test_payload_too_small_buffer_returns_zero() {
  char out[64];
  TEST_ASSERT_EQUAL_size_t(0, features::format_payload(sample_reading(), out, sizeof(out)));
  char exact[sizeof(kSampleJson)];  // room for the text and its terminator
  TEST_ASSERT_EQUAL_size_t(strlen(kSampleJson),
                           features::format_payload(sample_reading(), exact, sizeof(exact)));
  char one_short[sizeof(kSampleJson) - 1];
  TEST_ASSERT_EQUAL_size_t(0, features::format_payload(sample_reading(), one_short,
                                                       sizeof(one_short)));
}

static void test_payload_boot_and_dropped() {
  features::Reading r = sample_reading();
  r.boot = features::Boot::Brownout;
  r.dropped = 5;
  char out[640];
  TEST_ASSERT_TRUE(features::format_payload(r, out, sizeof(out)) > 0);
  TEST_ASSERT_NOT_NULL(strstr(out, "\"boot\":\"brownout\",\"dropped\":5}}"));
}

static void test_boot_names() {
  TEST_ASSERT_EQUAL_STRING("power", features::boot_name(features::Boot::Power));
  TEST_ASSERT_EQUAL_STRING("sleep", features::boot_name(features::Boot::Sleep));
  TEST_ASSERT_EQUAL_STRING("brownout", features::boot_name(features::Boot::Brownout));
  TEST_ASSERT_EQUAL_STRING("crash", features::boot_name(features::Boot::Crash));
}

static void test_histogram_bins_and_edges() {
  BleSeen slots[8];
  AddressTable t(slots, 8);
  const uint8_t a[6] = {1}, b[6] = {2}, c[6] = {3}, d[6] = {4}, e[6] = {5};
  t.add(a, true, -30);   // above the first edge
  t.add(b, true, -40);   // exactly on the first edge: first bin
  t.add(c, true, -41);   // just below: second bin
  t.add(d, true, -100);  // on the last edge: last bin above it
  t.add(e, true, -101);  // below the last edge
  const int edges[] = {-40, -70, -100};
  uint16_t counts[4];
  features::rssi_histogram(t, edges, 3, counts);
  TEST_ASSERT_EQUAL_UINT16(2, counts[0]);
  TEST_ASSERT_EQUAL_UINT16(1, counts[1]);
  TEST_ASSERT_EQUAL_UINT16(1, counts[2]);
  TEST_ASSERT_EQUAL_UINT16(1, counts[3]);
}

static void test_histogram_sums_to_total_and_matches_strong() {
  BleSeen slots[64];
  AddressTable t(slots, 64);
  for (uint8_t i = 0; i < 50; i++) {
    const uint8_t addr[6] = {i, 9, 9, 9, 9, 9};
    t.add(addr, i % 2, -35 - static_cast<int>(i) * 2);  // -35 down to -133
  }
  uint16_t counts[14];
  features::rssi_histogram(t, kEdges, 13, counts);
  unsigned sum = 0, at_or_above_70 = 0;
  for (size_t i = 0; i < 14; i++) sum += counts[i];
  for (size_t i = 0; i <= 6; i++) at_or_above_70 += counts[i];  // kEdges[6] is -70
  TEST_ASSERT_EQUAL_UINT(50, sum);
  TEST_ASSERT_EQUAL_UINT(t.counts(-70).strong, at_or_above_70);
}

static void test_histogram_of_empty_table() {
  BleSeen slots[2];
  AddressTable t(slots, 2);
  uint16_t counts[14];
  features::rssi_histogram(t, kEdges, 13, counts);
  for (uint16_t c : counts) TEST_ASSERT_EQUAL_UINT16(0, c);
}

static features::StoredReading stored(uint32_t seq) {
  features::StoredReading r{};
  r.seq = seq;
  return r;
}

static void test_retry_buffer_starts_empty_when_zeroed() {
  static features::RetryBuffer b;  // static storage is zeroed, like RTC memory
  TEST_ASSERT_TRUE(b.empty());
  b.pop_oldest();  // harmless when empty
  TEST_ASSERT_TRUE(b.empty());
}

static void test_retry_buffer_is_first_in_first_out() {
  features::RetryBuffer b{};
  b.push(stored(1));
  b.push(stored(2));
  b.push(stored(3));
  TEST_ASSERT_EQUAL_UINT32(3, b.newest().seq);
  TEST_ASSERT_EQUAL_UINT32(1, b.oldest().seq);
  b.pop_oldest();
  TEST_ASSERT_EQUAL_UINT32(2, b.oldest().seq);
  b.push(stored(4));
  b.pop_oldest();
  b.pop_oldest();
  TEST_ASSERT_EQUAL_UINT32(4, b.oldest().seq);
  b.pop_oldest();
  TEST_ASSERT_TRUE(b.empty());
  TEST_ASSERT_EQUAL_UINT32(0, b.dropped);
}

static void test_retry_buffer_full_drops_oldest() {
  features::RetryBuffer b{};
  for (uint32_t seq = 1; seq <= features::kRetrySlots + 3; seq++) b.push(stored(seq));
  TEST_ASSERT_EQUAL_UINT8(features::kRetrySlots, b.count);
  TEST_ASSERT_EQUAL_UINT32(3, b.dropped);
  for (uint32_t seq = 4; seq <= features::kRetrySlots + 3; seq++) {
    TEST_ASSERT_EQUAL_UINT32(seq, b.oldest().seq);
    b.pop_oldest();
  }
  TEST_ASSERT_TRUE(b.empty());
}

static void test_age_seconds_rounds_and_never_goes_negative() {
  TEST_ASSERT_EQUAL_UINT32(0, features::age_seconds(5000000, 5000000));
  TEST_ASSERT_EQUAL_UINT32(300, features::age_seconds(1000000, 301400000));
  TEST_ASSERT_EQUAL_UINT32(301, features::age_seconds(1000000, 301600000));
  TEST_ASSERT_EQUAL_UINT32(0, features::age_seconds(900000000, 2000000));  // clock reset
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
  RUN_TEST(test_empty_table_counts_zero);
  RUN_TEST(test_duplicates_count_once_with_strongest_rssi);
  RUN_TEST(test_random_flag_is_part_of_identity);
  RUN_TEST(test_threshold_is_inclusive);
  RUN_TEST(test_full_table_sets_overflow_only_for_new_addresses);
  RUN_TEST(test_unavailable_rssi_counts_as_weakest);
  RUN_TEST(test_wipe_zeroes_every_slot);
  RUN_TEST(test_payload_matches_sample);
  RUN_TEST(test_payload_overflow_and_rounding);
  RUN_TEST(test_payload_non_finite_sound_stays_valid_json);
  RUN_TEST(test_payload_too_small_buffer_returns_zero);
  RUN_TEST(test_payload_boot_and_dropped);
  RUN_TEST(test_boot_names);
  RUN_TEST(test_histogram_bins_and_edges);
  RUN_TEST(test_histogram_sums_to_total_and_matches_strong);
  RUN_TEST(test_histogram_of_empty_table);
  RUN_TEST(test_retry_buffer_starts_empty_when_zeroed);
  RUN_TEST(test_retry_buffer_is_first_in_first_out);
  RUN_TEST(test_retry_buffer_full_drops_oldest);
  RUN_TEST(test_age_seconds_rounds_and_never_goes_negative);
  return UNITY_END();
}
