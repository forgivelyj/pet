#include "pet_runtime_config.h"

#include <cctype>
#include <cstdlib>

namespace pet {
namespace {

int hex_val(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
  if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
  return -1;
}

std::string trim_copy(const std::string& s) {
  size_t start = 0;
  while (start < s.size() && std::isspace(static_cast<unsigned char>(s[start]))) {
    ++start;
  }
  size_t end = s.size();
  while (end > start && std::isspace(static_cast<unsigned char>(s[end - 1]))) {
    --end;
  }
  return s.substr(start, end - start);
}

}  // namespace

bool is_provisioned(const RuntimeConfig& cfg) {
  const std::string ssid = trim_copy(cfg.wifi_ssid);
  const std::string host = trim_copy(cfg.core_host);
  if (ssid.empty() || ssid == "YOUR_WIFI_SSID") {
    return false;
  }
  if (host.empty()) {
    return false;
  }
  return cfg.core_port > 0;
}

std::string url_decode(const std::string& encoded) {
  std::string out;
  out.reserve(encoded.size());
  for (size_t i = 0; i < encoded.size(); ++i) {
    const char c = encoded[i];
    if (c == '+') {
      out.push_back(' ');
    } else if (c == '%' && i + 2 < encoded.size()) {
      const int hi = hex_val(encoded[i + 1]);
      const int lo = hex_val(encoded[i + 2]);
      if (hi >= 0 && lo >= 0) {
        out.push_back(static_cast<char>((hi << 4) | lo));
        i += 2;
      } else {
        out.push_back(c);
      }
    } else {
      out.push_back(c);
    }
  }
  return out;
}

bool parse_provisioning_form(const std::string& form_body, RuntimeConfig& cfg) {
  RuntimeConfig next = cfg;
  bool has_ssid = false;
  bool has_host = false;

  size_t pos = 0;
  while (pos <= form_body.size()) {
    size_t amp = form_body.find('&', pos);
    if (amp == std::string::npos) {
      amp = form_body.size();
    }
    const std::string pair = form_body.substr(pos, amp - pos);
    const size_t eq = pair.find('=');
    if (eq != std::string::npos) {
      const std::string key = url_decode(pair.substr(0, eq));
      const std::string val = url_decode(pair.substr(eq + 1));
      if (key == "ssid") {
        next.wifi_ssid = trim_copy(val);
        has_ssid = !next.wifi_ssid.empty();
      } else if (key == "pass") {
        next.wifi_password = val;  // preserve intentional spaces in passwords
      } else if (key == "host") {
        next.core_host = trim_copy(val);
        has_host = !next.core_host.empty();
      } else if (key == "port") {
        const std::string p = trim_copy(val);
        if (!p.empty()) {
          char* endptr = nullptr;
          long parsed = std::strtol(p.c_str(), &endptr, 10);
          if (endptr && *endptr == '\0' && parsed >= 1 && parsed <= 65535) {
            next.core_port = static_cast<uint16_t>(parsed);
          }
        }
      } else if (key == "device_id") {
        const std::string id = trim_copy(val);
        if (!id.empty()) {
          next.device_id = id;
        }
      }
    }
    if (amp == form_body.size()) {
      break;
    }
    pos = amp + 1;
  }

  if (!has_ssid || !has_host) {
    return false;
  }
  cfg = next;
  return true;
}

}  // namespace pet
