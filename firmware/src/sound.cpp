#include "sound.h"

#include <Arduino.h>
#include <ESP_I2S.h>

#include "config.h"

namespace {

I2SClass i2s;
int16_t frame[SOUND_FRAME_SAMPLES];
float levels[SOUND_MAX_FRAMES];

// Fills buf completely or returns false on a read error or stall.
bool read_samples(int16_t* buf, size_t count) {
  uint8_t* dst = reinterpret_cast<uint8_t*>(buf);
  size_t want = count * sizeof(int16_t);
  while (want > 0) {
    size_t got = i2s.readBytes(reinterpret_cast<char*>(dst), want);
    if (got == 0) return false;
    dst += got;
    want -= got;
  }
  return true;
}

}  // namespace

bool sound_measure(uint32_t sample_ms, features::SoundSummary* out, size_t* frames_out) {
  i2s.setPinsPdmRx(MIC_CLK_PIN, MIC_DATA_PIN);
  if (!i2s.begin(I2S_MODE_PDM_RX, MIC_SAMPLE_RATE_HZ, I2S_DATA_BIT_WIDTH_16BIT,
                 I2S_SLOT_MODE_MONO)) {
    return false;
  }

  bool ok = true;
  // Discard the start-up transient, one frame-sized chunk at a time.
  size_t discard = MIC_SAMPLE_RATE_HZ * MIC_DISCARD_MS / 1000;
  while (ok && discard > 0) {
    size_t n = discard < SOUND_FRAME_SAMPLES ? discard : SOUND_FRAME_SAMPLES;
    ok = read_samples(frame, n);
    discard -= n;
  }

  size_t frames = sample_ms / SOUND_FRAME_MS;
  if (frames > SOUND_MAX_FRAMES) frames = SOUND_MAX_FRAMES;
  size_t done = 0;
  while (ok && done < frames) {
    ok = read_samples(frame, SOUND_FRAME_SAMPLES);
    if (ok) levels[done++] = features::frame_dbfs(frame, SOUND_FRAME_SAMPLES);
  }
  i2s.end();

  if (!ok) return false;
  *out = features::summarize_levels(levels, done, SOUND_BACKGROUND_PERCENTILE);
  *frames_out = done;
  return true;
}
