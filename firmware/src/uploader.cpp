#include "uploader.h"

#include <HTTPClient.h>
#include <NetworkClientSecure.h>
#include <WiFi.h>

#include <string.h>

#include "rtc_store.h"

#if __has_include("secrets.h")
#include "secrets.h"
#else
#error "Copy include/secrets.example.h to include/secrets.h and fill it in."
#endif

namespace {

NetworkClientSecure* client = nullptr;
HTTPClient* http = nullptr;

void copy_reply(const String& text, char* reply, size_t reply_len) {
  if (reply_len == 0) return;
  strncpy(reply, text.c_str(), reply_len - 1);
  reply[reply_len - 1] = '\0';
}

bool wait_connected(uint32_t start, uint32_t timeout_ms) {
  while (WiFi.status() != WL_CONNECTED) {
    if (millis() - start >= timeout_ms) return false;
    delay(20);
  }
  return true;
}

}  // namespace

bool wifi_connect(uint32_t timeout_ms, int* rssi) {
  RtcState& rtc = rtc_state();
  const char* pass = WIFI_PASSWORD[0] ? WIFI_PASSWORD : nullptr;
  WiFi.mode(WIFI_STA);
  const uint32_t start = millis();
  if (rtc.ap_cached)
    WiFi.begin(WIFI_SSID, pass, rtc.ap_channel, rtc.ap_bssid);
  else
    WiFi.begin(WIFI_SSID, pass);
  if (!wait_connected(start, timeout_ms)) {
    rtc.ap_cached = false;
    return false;
  }
  rtc.ap_channel = WiFi.channel();
  memcpy(rtc.ap_bssid, WiFi.BSSID(), sizeof(rtc.ap_bssid));
  rtc.ap_cached = true;
  *rssi = WiFi.RSSI();
  return true;
}

int upload_json(const char* json, size_t len, uint32_t timeout_ms, char* reply, size_t reply_len) {
  if (http == nullptr) {
    client = new NetworkClientSecure;
    client->useBuiltinCACertBundle();
    http = new HTTPClient;
    http->setReuse(true);
    http->setConnectTimeout(timeout_ms);
    http->setTimeout(timeout_ms);
    if (!http->begin(*client, API_URL)) {
      copy_reply("bad API_URL", reply, reply_len);
      wifi_off();
      return HTTPC_ERROR_CONNECTION_REFUSED;
    }
    http->addHeader("Content-Type", "application/json");
    http->addHeader("x-api-key", DEVICE_API_KEY);
  }
  const int status = http->POST(reinterpret_cast<uint8_t*>(const_cast<char*>(json)), len);
  copy_reply(status > 0 ? http->getString() : HTTPClient::errorToString(status), reply, reply_len);
  return status;
}

void wifi_off() {
  if (http != nullptr) {
    http->end();
    delete http;
    http = nullptr;
  }
  delete client;
  client = nullptr;
  WiFi.mode(WIFI_OFF);
}
