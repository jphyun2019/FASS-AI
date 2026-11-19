// Onboard PDM microphone (docs/design.md section 4.3).
#pragma once

#include "features.h"

// Starts the mic, discards MIC_DISCARD_MS, measures sample_ms of audio in
// SOUND_FRAME_MS frames, and stops the mic. Audio is overwritten frame by
// frame and never stored. Returns false if the mic fails to start or read.
bool sound_measure(uint32_t sample_ms, features::SoundSummary* out, size_t* frames_out);
