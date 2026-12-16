#pragma once

#include <cstdint>
#include <string>

namespace pet {

struct RuntimeConfig {
  std::string wifi_ssid;
  std::string wifi_password;
  std::string core_host = "192.168.1.100";
  uint16_t core_port = 8765;
  std::string device_id = "esp32_desk_01";
};

// Returns true when Wi-Fi SSID and pet-core host are genuinely configured (not placeholders).
bool is_provisioned(const RuntimeConfig& cfg);

// Decodes application/x-www-form-urlencoded values (including '+' -> ' ' and %XX UTF-8 bytes).
std::string url_decode(const std::string& encoded);

// Parses an HTTP form body (`ssid=...&pass=...&host=...&port=...&device_id=...`) into `cfg`.
// Returns true if required fields (non-empty `ssid` and `host`) were present and valid.
bool parse_provisioning_form(const std::string& form_body, RuntimeConfig& cfg);

}  // namespace pet
