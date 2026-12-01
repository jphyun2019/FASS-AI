// Onboard PDM microphone (docs/design.md section 4.3).
#pragma once

#include "features.h"

// Starts the mic, discards MIC_DISCARD_MS, measures sample_ms of audio in
// SOUND_FRAME_MS frames, and stops the mic. Audio is overwritten frame by
// frame and never stored. Returns false if the mic fails to start or read.
bool sound_measure(uint32_t sample_ms, features::SoundSummary* out, size_t* frames_out);

// Smallest and largest raw sample in the last frame measured. A debugging aid
// for telling a silent room (small spread) from a dead mic (no spread at all).
void sound_last_raw_range(int16_t* min_out, int16_t* max_out);
