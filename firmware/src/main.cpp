// Development build: each cycle runs the BLE scan and the sound sample
// together, then turns Bluetooth off, joins WiFi, and uploads the reading
// (docs/design.md section 4.1). It prints one block of counts, levels, the
// upload result, and a signal-strength bar graph over serial. Deep sleep,
// the retry buffer, and a seq that survives sleep come in step 7.
#include <Arduino.h>
#include <esp_mac.h>

#include <stdarg.h>

#include "ble_scan.h"
#include "config.h"
#include "features.h"
#include "sound.h"
#include "uploader.h"

#ifndef DEV_MODE
#error "Only the DEV_MODE build exists until step 7 adds the deep-sleep cycle."
#endif

namespace {

constexpr size_t kLevels = sizeof(DEV_RSSI_LEVELS) / sizeof(DEV_RSSI_LEVELS[0]);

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

// Bucket i holds devices whose best signal is in [edge i, edge i-1).
// Counted before the table is wiped; the graph is printed from the counts.
void bucket_counts(const features::AddressTable& t, unsigned total, unsigned counts[kLevels + 1]) {
  unsigned above = 0;
  for (size_t i = 0; i < kLevels; i++) {
    const unsigned at_or_above = t.count_at_or_above(DEV_RSSI_LEVELS[i]);
    counts[i] = at_or_above - above;
    above = at_or_above;
  }
  counts[kLevels] = total - above;
}

void put_ble_graph(const unsigned counts[kLevels + 1]) {
  unsigned biggest = 0;
  for (size_t i = 0; i <= kLevels; i++) biggest = counts[i] > biggest ? counts[i] : biggest;

  put("  signal (dBm)  | devices\n");
  char label[24];
  for (size_t i = 0; i <= kLevels; i++) {
    if (i == 0)
      snprintf(label, sizeof(label), ">= %d", DEV_RSSI_LEVELS[0]);
    else if (i == kLevels)
      snprintf(label, sizeof(label), "< %d", DEV_RSSI_LEVELS[kLevels - 1]);
    else
      snprintf(label, sizeof(label), "%d to %d", DEV_RSSI_LEVELS[i], DEV_RSSI_LEVELS[i - 1] - 1);
    put_bar(label, counts[i], biggest);
    if (i < kLevels && DEV_RSSI_LEVELS[i] == RSSI_THRESHOLD_DBM)
      put("  ------------- strong above, weak below (threshold %d dBm)\n", RSSI_THRESHOLD_DBM);
  }
}

char device_id[12];
uint32_t seq = 0;              // readings taken since boot; step 7 keeps it across sleep
uint32_t upload_failures = 0;  // since boot

// Joins WiFi, sends the reading, and adds one "upload" line to the output.
void upload(features::Reading& r, uint32_t cycle_start) {
  const uint32_t t0 = millis();
  int rssi = 0;
  if (!wifi_connect(WIFI_CONNECT_TIMEOUT_MS, &rssi)) {
    upload_failures++;
    put("upload            failed: WiFi did not connect within %u s\n",
        static_cast<unsigned>(WIFI_CONNECT_TIMEOUT_MS / 1000));
    wifi_off();
    return;
  }
  const uint32_t t1 = millis();
  r.wifi_rssi = rssi;
  r.awake_ms = millis() - cycle_start;
  char json[512];
  const size_t len = features::format_payload(r, json, sizeof(json));
  if (len == 0) {
    upload_failures++;
    put("upload            failed: payload did not fit in %u bytes\n",
        static_cast<unsigned>(sizeof(json)));
    wifi_off();
    return;
  }
  char reply[160];
  const int status = upload_json(json, len, HTTP_TIMEOUT_MS, reply, sizeof(reply));
  const uint32_t t2 = millis();
  wifi_off();
  if (status != 201 && status != 200) upload_failures++;
  put("upload            %s %d, wifi %d dBm, join %.1f s, post %.1f s: %s\n",
      status > 0 ? "HTTP" : "error", status, rssi, (t1 - t0) / 1000.0, (t2 - t1) / 1000.0, reply);
}

}  // namespace

void setup() {
  Serial.begin(115200);
  const uint32_t start = millis();
  while (!Serial && millis() - start < 5000) delay(10);
  uint8_t mac[6];
  esp_efuse_mac_get_default(mac);
  features::format_device_id(mac, device_id);
}

void loop() {
  const uint32_t cycle_start = millis();
  seq++;
  used = 0;

  const bool scanning = ble_scan_begin(BLE_SCAN_MS);
  features::SoundSummary sound{};
  size_t frames = 0;
  const bool sound_ok = sound_measure(SOUND_SAMPLE_MS, &sound, &frames);
  const bool scanned = scanning && ble_scan_end(BLE_SCAN_MS + 2000);

  put("\n== reading %u ", static_cast<unsigned>(seq));
  for (int i = 0; i < 50; i++) put("=");
  put("\n");
  if (scanned) {
    const features::AddressTable& t = ble_table();
    const features::BleCounts c = t.counts(RSSI_THRESHOLD_DBM);
    put("bluetooth         %u devices, %u strong (>= %d dBm), %u random-address%s\n",
        static_cast<unsigned>(c.total), static_cast<unsigned>(c.strong), RSSI_THRESHOLD_DBM,
        static_cast<unsigned>(c.random_addr), c.overflow ? ", TABLE FULL" : "");
    put_sound(sound_ok, sound);

    // A failed mic still uploads: its levels read -120 dBFS on the website.
    features::Reading r{};
    r.device_id = device_id;
    r.fw = FW_VERSION;
    r.seq = seq;
    r.age_s = 0;
    r.interval_s = DEV_INTERVAL_S;
    r.scan_ms = BLE_SCAN_MS;
    r.ble = c;
    r.rssi_threshold = RSSI_THRESHOLD_DBM;
    r.sample_ms = SOUND_SAMPLE_MS;
    r.sound = sound;
    r.upload_failures = upload_failures;
    unsigned buckets[kLevels + 1];
    bucket_counts(t, c.total, buckets);
    ble_wipe();  // counts are copied; no address stays in RAM during upload
    upload(r, cycle_start);
    put_ble_graph(buckets);
  } else {
    // No upload: zero devices would look like an empty room. The skipped
    // seq shows up as a gap on the website.
    put("bluetooth         scan %s, reading not uploaded\n",
        scanning ? "did not finish in time" : "failed to start");
    put_sound(sound_ok, sound);
    ble_wipe();
  }

  Serial.print(out);
  const uint32_t elapsed = millis() - cycle_start;
  if (elapsed < DEV_INTERVAL_S * 1000) delay(DEV_INTERVAL_S * 1000 - elapsed);
}
