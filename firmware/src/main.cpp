// The wake cycle (docs/design.md section 4.1): BLE scan and sound sample
// together, then Bluetooth off, WiFi on, and upload of this reading plus any
// left in the retry buffer.
//
// Production build: one cycle per wake, then deep sleep for the rest of
// INTERVAL_S. Nothing is printed.
// DEV_MODE build: the same cycle every DEV_INTERVAL_S with a plain delay
// instead of deep sleep, printing one block per reading: counts, levels,
// the upload result, and a signal-strength bar graph.
#include <Arduino.h>
#include <esp_mac.h>
#include <esp_sleep.h>

#include <stdarg.h>

#include "ble_scan.h"
#include "config.h"
#include "features.h"
#include "rtc_store.h"
#include "sound.h"
#include "uploader.h"

namespace {

constexpr size_t kEdges = sizeof(RSSI_BIN_EDGES) / sizeof(RSSI_BIN_EDGES[0]);
constexpr size_t kBins = kEdges + 1;
static_assert(kEdges <= features::kMaxRssiEdges, "too many RSSI_BIN_EDGES");

// The whole cycle's output is built here and printed in one call.
char out[2048];
size_t used = 0;

void put(const char* fmt, ...) {
  if (used >= sizeof(out)) return;
  va_list args;
  va_start(args, fmt);
  const int n = vsnprintf(out + used, sizeof(out) - used, fmt, args);
  va_end(args);
  if (n > 0) used += static_cast<size_t>(n);
  if (used > sizeof(out)) used = sizeof(out);
}

void put_sound(bool ok, const features::SoundSummary& s) {
  if (!ok) {
    put("sound             mic failed to start or read\n");
    return;
  }
  int16_t raw_min = 0, raw_max = 0;
  sound_last_raw_range(&raw_min, &raw_max);
  put("sound             avg %6.1f  background %6.1f  peak %6.1f dBFS  spread %4.1f dB  raw %d..%d\n",
      s.avg_dbfs, s.background_dbfs, s.peak_dbfs, s.std_db, raw_min, raw_max);
}

void put_bar(const char* label, unsigned count, unsigned biggest) {
  unsigned len = biggest ? (count * DEV_BAR_WIDTH + biggest - 1) / biggest : 0;
  put("  %-13s |", label);
  for (unsigned i = 0; i < len; i++) put("#");
  put("%*s %u\n", static_cast<int>(DEV_BAR_WIDTH - len), "", count);
}

// Bar graph of the payload's signal-strength bins, strongest first.
void put_ble_graph(const uint16_t counts[kBins]) {
  unsigned biggest = 0;
  for (size_t i = 0; i < kBins; i++) biggest = counts[i] > biggest ? counts[i] : biggest;

  put("  signal (dBm)  | devices\n");
  char label[24];
  for (size_t i = 0; i < kBins; i++) {
    if (i == 0)
      snprintf(label, sizeof(label), ">= %d", RSSI_BIN_EDGES[0]);
    else if (i == kEdges)
      snprintf(label, sizeof(label), "< %d", RSSI_BIN_EDGES[kEdges - 1]);
    else
      snprintf(label, sizeof(label), "%d to %d", RSSI_BIN_EDGES[i], RSSI_BIN_EDGES[i - 1] - 1);
    put_bar(label, counts[i], biggest);
    if (i < kEdges && RSSI_BIN_EDGES[i] == RSSI_THRESHOLD_DBM)
      put("  ------------- strong above, weak below (threshold %d dBm)\n", RSSI_THRESHOLD_DBM);
  }
}

features::Boot boot_reason() {
  switch (esp_reset_reason()) {
    case ESP_RST_DEEPSLEEP:
      return features::Boot::Sleep;
    case ESP_RST_BROWNOUT:
    case ESP_RST_PWR_GLITCH:
      return features::Boot::Brownout;
    case ESP_RST_PANIC:
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT:
    case ESP_RST_CPU_LOCKUP:
      return features::Boot::Crash;
    default:  // power-on, reset button, USB or software reset (flashing)
      return features::Boot::Power;
  }
}

#ifdef DEV_MODE
constexpr uint32_t kIntervalS = DEV_INTERVAL_S;
#else
constexpr uint32_t kIntervalS = INTERVAL_S;
#endif

char device_id[12];
features::Boot boot = features::Boot::Power;  // this wake's; set in setup()

features::Reading to_payload(const features::StoredReading& s, bool current, int wifi_rssi,
                             uint32_t cycle_start) {
  features::Reading r{};
  r.device_id = device_id;
  r.fw = FW_VERSION;
  r.seq = s.seq;
  // Section 5: age_s is 0 unless the reading waited in the retry buffer.
  r.age_s = current ? 0 : features::age_seconds(s.taken_us, rtc_now_us());
  r.interval_s = kIntervalS;
  r.scan_ms = BLE_SCAN_MS;
  r.ble = s.ble;
  r.rssi_threshold = RSSI_THRESHOLD_DBM;
  r.sample_ms = SOUND_SAMPLE_MS;
  r.sound = s.sound;
  r.wifi_rssi = wifi_rssi;
  r.awake_ms = current ? millis() - cycle_start : s.awake_ms;
  r.upload_failures = s.upload_failures;
  r.rssi_edges = RSSI_BIN_EDGES;
  r.rssi_edge_count = kEdges;
  r.rssi_counts = s.rssi_counts;
  r.boot = s.boot;
  r.dropped = s.dropped;
  return r;
}

// Sends everything in the retry buffer, oldest first, stopping at the first
// failure. The current reading, if any, is already the newest entry.
void upload_pending(uint32_t cycle_start) {
  RtcState& rtc = rtc_state();
  if (rtc.pending.empty()) return;
  if (rtc.seq <= TEST_FAILED_UPLOADS) {
    rtc.upload_failures++;
    put("upload            skipped on purpose (retry test), %u waiting\n",
        static_cast<unsigned>(rtc.pending.count));
    return;
  }
  const uint32_t t0 = millis();
  int rssi = 0;
  if (!wifi_connect(WIFI_CONNECT_TIMEOUT_MS, &rssi)) {
    rtc.upload_failures++;
    wifi_off();
    put("upload            failed: WiFi did not connect within %u s, %u waiting\n",
        static_cast<unsigned>(WIFI_CONNECT_TIMEOUT_MS / 1000),
        static_cast<unsigned>(rtc.pending.count));
    return;
  }
  const uint32_t t1 = millis();
  unsigned sent = 0, from_buffer = 0;
  int status = 0;
  char reply[160] = "";
  while (!rtc.pending.empty()) {
    const features::StoredReading& s = rtc.pending.oldest();
    const bool current = s.seq == rtc.seq;
    const features::Reading r = to_payload(s, current, rssi, cycle_start);
    char json[768];
    const size_t len = features::format_payload(r, json, sizeof(json));
    if (len == 0) {  // cannot happen with these field sizes; drop rather than retry forever
      rtc.pending.pop_oldest();
      continue;
    }
    status = upload_json(json, len, HTTP_TIMEOUT_MS, reply, sizeof(reply));
    if (status == 400) {  // the server will never accept it; do not block the rest
      rtc.upload_failures++;
      rtc.pending.pop_oldest();
      continue;
    }
    if (status != 201 && status != 200) {  // 200: server already had it
      rtc.upload_failures++;
      break;
    }
    rtc.pending.pop_oldest();
    sent++;
    if (!current) from_buffer++;
  }
  const uint32_t t2 = millis();
  wifi_off();
  put("upload            %s %d, sent %u (%u from retry buffer), %u waiting, wifi %d dBm, "
      "join %.1f s, post %.1f s: %s\n",
      status > 0 ? "HTTP" : "error", status, sent, from_buffer,
      static_cast<unsigned>(rtc.pending.count), rssi, (t1 - t0) / 1000.0,
      (t2 - t1) / 1000.0, reply);
}

void run_cycle(uint32_t cycle_start) {
  RtcState& rtc = rtc_state();
  rtc.seq++;
  used = 0;

  const bool scanning = ble_scan_begin(BLE_SCAN_MS);
  features::SoundSummary sound{};
  size_t frames = 0;
  const bool sound_ok = sound_measure(SOUND_SAMPLE_MS, &sound, &frames);
  const bool scanned = scanning && ble_scan_end(BLE_SCAN_MS + 2000);

  put("\n== reading %u ", static_cast<unsigned>(rtc.seq));
  for (int i = 0; i < 50; i++) put("=");
  put("\n");
  features::StoredReading taken{};
  if (scanned) {
    const features::AddressTable& t = ble_table();
    const features::BleCounts c = t.counts(RSSI_THRESHOLD_DBM);
    put("bluetooth         %u devices, %u strong (>= %d dBm), %u random-address%s\n",
        static_cast<unsigned>(c.total), static_cast<unsigned>(c.strong), RSSI_THRESHOLD_DBM,
        static_cast<unsigned>(c.random_addr), c.overflow ? ", TABLE FULL" : "");
    taken.seq = rtc.seq;
    taken.taken_us = rtc_now_us();
    taken.upload_failures = rtc.upload_failures;
    taken.ble = c;
    taken.sound = sound;  // a failed mic still uploads: -120 dBFS on the website
    features::rssi_histogram(t, RSSI_BIN_EDGES, kEdges, taken.rssi_counts);
    taken.boot = boot;
    taken.dropped = rtc.pending.dropped;
    rtc.pending.push(taken);
  } else {
    // Not stored: zero devices would look like an empty room. The skipped
    // seq shows up as a gap on the website.
    put("bluetooth         scan %s, reading not kept\n",
        scanning ? "did not finish in time" : "failed to start");
  }
  ble_wipe();  // counts are copied; no address stays in RAM during upload
  put_sound(sound_ok, sound);

  upload_pending(cycle_start);

  // A current reading that did not go out waits with this cycle's awake time.
  if (!rtc.pending.empty() && rtc.pending.newest().seq == rtc.seq)
    rtc.pending.newest().awake_ms = millis() - cycle_start;

  if (scanned) put_ble_graph(taken.rssi_counts);
}

void read_device_id() {
  uint8_t mac[6];
  esp_efuse_mac_get_default(mac);
  features::format_device_id(mac, device_id);
}

}  // namespace

#ifdef DEV_MODE

void setup() {
  Serial.begin(115200);
  const uint32_t start = millis();
  while (!Serial && millis() - start < 5000) delay(10);
  read_device_id();
  boot = boot_reason();
}

void loop() {
  const uint32_t cycle_start = millis();
  run_cycle(cycle_start);
  boot = features::Boot::Sleep;  // dev build: later readings stand in for timer wakes
  Serial.print(out);
  const uint32_t elapsed = millis() - cycle_start;
  if (elapsed < kIntervalS * 1000) delay(kIntervalS * 1000 - elapsed);
}

#else

void setup() {
  read_device_id();
  boot = boot_reason();
  run_cycle(0);  // millis() counts from this wake
  const uint64_t awake_us = static_cast<uint64_t>(millis()) * 1000;
  const uint64_t interval_us = static_cast<uint64_t>(kIntervalS) * 1000000;
  const uint64_t sleep_us = awake_us + 1000000 < interval_us ? interval_us - awake_us : 1000000;
  esp_sleep_enable_timer_wakeup(sleep_us);
  esp_deep_sleep_start();
}

void loop() {}

#endif
