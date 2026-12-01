#include "rtc_store.h"

#include <esp_attr.h>
#include <sys/time.h>

namespace {
// RTC_DATA_ATTR memory is zeroed at power-up and kept through deep sleep.
// RtcState has no constructor, so nothing resets it on wake.
RTC_DATA_ATTR RtcState state;
}  // namespace

RtcState& rtc_state() { return state; }

int64_t rtc_now_us() {
  timeval tv;
  gettimeofday(&tv, nullptr);
  return static_cast<int64_t>(tv.tv_sec) * 1000000 + tv.tv_usec;
}
