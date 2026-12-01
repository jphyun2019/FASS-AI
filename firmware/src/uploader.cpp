#include "uploader.h"

#include <HTTPClient.h>
#include <NetworkClientSecure.h>
#include <WiFi.h>

#include <string.h>

#if __has_include("secrets.h")
#include "secrets.h"
#else
#error "Copy include/secrets.example.h to include/secrets.h and fill it in."
#endif

bool wifi_connect(uint32_t timeout_ms, int* rssi) {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD[0] ? WIFI_PASSWORD : nullptr);
  const uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED) {
    if (millis() - start >= timeout_ms) return false;
    delay(50);
  }
  *rssi = WiFi.RSSI();
  return true;
}

static void copy_reply(const String& text, char* reply, size_t reply_len) {
  if (reply_len == 0) return;
  strncpy(reply, text.c_str(), reply_len - 1);
  reply[reply_len - 1] = '\0';
}

int upload_json(const char* json, size_t len, uint32_t timeout_ms, char* reply, size_t reply_len) {
  NetworkClientSecure client;
  client.useBuiltinCACertBundle();
  HTTPClient http;
  http.setConnectTimeout(timeout_ms);
  http.setTimeout(timeout_ms);
  if (!http.begin(client, API_URL)) {
    copy_reply("bad API_URL", reply, reply_len);
    return HTTPC_ERROR_CONNECTION_REFUSED;
  }
  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-api-key", DEVICE_API_KEY);
  const int status = http.POST(reinterpret_cast<uint8_t*>(const_cast<char*>(json)), len);
  copy_reply(status > 0 ? http.getString() : HTTPClient::errorToString(status), reply, reply_len);
  http.end();
  return status;
}

void wifi_off() {
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
}
