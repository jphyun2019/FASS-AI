// State kept in RTC memory across deep sleep (docs/design.md section 4.4):
// the seq counter, failed-upload count, retry buffer, and cached WiFi access
// point. It survives deep sleep but not a power loss or reset.
#pragma once

#include <stdint.h>

#include "features.h"

struct RtcState {
  uint32_t seq;              // last reading number taken
  uint32_t upload_failures;  // failed upload attempts since power-up
  features::RetryBuffer pending;
  bool ap_cached;            // channel and bssid below are from a good join
  int32_t ap_channel;
  uint8_t ap_bssid[6];       // the access point's address, not a scanned device
};

RtcState& rtc_state();

// Microseconds on the RTC clock, which keeps running through deep sleep.
int64_t rtc_now_us();
