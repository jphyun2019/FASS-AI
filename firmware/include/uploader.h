// WiFi connect and HTTPS POST (docs/design.md section 4.4).
#pragma once

#include <stddef.h>
#include <stdint.h>

// Joins the network in secrets.h. If an access point is cached in RTC
// memory it joins that one directly, which skips the channel scan; a failed
// cached join clears the cache so the next wake scans. Returns false if not
// connected within timeout_ms. On success *rssi is the signal in dBm.
bool wifi_connect(uint32_t timeout_ms, int* rssi);

// POSTs one JSON payload to API_URL with the device key. The connection is
// kept open between calls, so several buffered readings share one TLS
// handshake. The server's certificate is checked against the core's
// built-in root CA bundle. Returns the HTTP status, or a negative
// HTTPClient error code. The response body (or error text) goes into reply.
int upload_json(const char* json, size_t len, uint32_t timeout_ms, char* reply, size_t reply_len);

// Closes the connection and turns the WiFi radio off.
void wifi_off();
