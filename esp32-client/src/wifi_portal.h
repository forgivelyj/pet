#pragma once

#include <Arduino.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>

#include <functional>

#include "pet_config.h"
#include "pet_runtime_config.h"

namespace pet {

// Self-contained AP Captive Portal + NVS flash persistence (zero extra third-party libs).
//
// Boot flow:
// 1. Load saved config from NVS ("pet_cfg"), falling back to compile-time pet_config.h.
// 2. If user holds BOOT (GPIO0) for >= 3s on startup, force AP setup mode.
// 3. Otherwise try connecting to Wi-Fi for 15s; if unconfigured or failed, launch open AP
//    `AI-Pet-Setup-XXXX` at http://192.168.4.1/ with DNS captive portal redirect.
class WifiProvisioningPortal {
 public:
  WifiProvisioningPortal() : server_(80) {}

  void load_config(RuntimeConfig& cfg) {
    cfg.wifi_ssid = PET_WIFI_SSID;
    cfg.wifi_password = PET_WIFI_PASSWORD;
    cfg.core_host = PET_CORE_HOST;
    cfg.core_port = PET_CORE_PORT;
    cfg.device_id = PET_DEVICE_ID;

    Preferences prefs;
    if (prefs.begin("pet_cfg", true)) {
      String ssid = prefs.getString("ssid", "");
      String pass = prefs.getString("pass", "");
      String host = prefs.getString("host", "");
      uint16_t port = prefs.getUShort("port", PET_CORE_PORT);
      String dev_id = prefs.getString("device_id", "");
      prefs.end();

      if (ssid.length() > 0) cfg.wifi_ssid = ssid.c_str();
      if (pass.length() > 0 || ssid.length() > 0) cfg.wifi_password = pass.c_str();
      if (host.length() > 0) cfg.core_host = host.c_str();
      if (port > 0) cfg.core_port = port;
      if (dev_id.length() > 0) cfg.device_id = dev_id.c_str();
    }
  }

  void save_config(const RuntimeConfig& cfg) {
    Preferences prefs;
    if (prefs.begin("pet_cfg", false)) {
      prefs.putString("ssid", cfg.wifi_ssid.c_str());
      prefs.putString("pass", cfg.wifi_password.c_str());
      prefs.putString("host", cfg.core_host.c_str());
      prefs.putUShort("port", cfg.core_port);
      prefs.putString("device_id", cfg.device_id.c_str());
      prefs.end();
    }
  }

  void clear_config() {
    Preferences prefs;
    if (prefs.begin("pet_cfg", false)) {
      prefs.clear();
      prefs.end();
    }
  }

  // Checks whether the user is holding BOOT (PIN_PTT_BUTTON) for 3 seconds at boot
  // to force re-entering hotspot provisioning mode.
  bool check_force_portal_button() {
    if (digitalRead(PIN_PTT_BUTTON) != LOW) {
      return false;
    }
    Serial.println("[PORTAL] BOOT button held at startup — keep holding 3s to enter Wi-Fi setup...");
    const unsigned long start = millis();
    while (digitalRead(PIN_PTT_BUTTON) == LOW) {
      if (millis() - start >= 3000) {
        Serial.println("[PORTAL] Force provisioning triggered!");
        return true;
      }
      delay(25);
    }
    return false;
  }

  // Attempts Wi-Fi STA connection using `cfg`. If unprovisioned or connection times out,
  // enters blocking AP Captive Portal mode until user saves new settings and reboots.
  void ensure_wifi_connected(RuntimeConfig& cfg,
                             const std::function<void()>& idle_tick = nullptr) {
    load_config(cfg);
    const bool forced = check_force_portal_button();

    if (!forced && is_provisioned(cfg)) {
      if (try_connect_sta(cfg, 15000, idle_tick)) {
        return;
      }
      Serial.println("[WIFI] STA connection timed out, launching AP Captive Portal...");
    } else {
      Serial.println("[WIFI] Device not provisioned (or forced), launching AP Captive Portal...");
    }

    run_captive_portal_forever(cfg, idle_tick);
  }

 private:
  bool try_connect_sta(const RuntimeConfig& cfg,
                       unsigned long timeout_ms,
                       const std::function<void()>& idle_tick) {
    WiFi.mode(WIFI_STA);
    WiFi.begin(cfg.wifi_ssid.c_str(), cfg.wifi_password.c_str());
    Serial.printf("[WIFI] Connecting to %s", cfg.wifi_ssid.c_str());
    const unsigned long start = millis();
    while (WiFi.status() != WL_CONNECTED) {
      if (millis() - start >= timeout_ms) {
        Serial.println("\n[WIFI] Connect timeout.");
        return false;
      }
      if (idle_tick) {
        idle_tick();
      }
      delay(50);
    }
    Serial.printf("\n[WIFI] Connected! IP=%s\n", WiFi.localIP().toString().c_str());
    return true;
  }

  String build_portal_html(const RuntimeConfig& cfg) const {
    String html = F(
        "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'>"
        "<title>AI 桌宠配网</title>"
        "<style>"
        "body{margin:0;padding:20px;background:#0b1120;color:#f1f5f9;font-family:-apple-system,sans-serif;}"
        ".card{max-width:400px;margin:0 auto;background:#111a2e;border:1px solid #26344f;border-radius:16px;padding:20px;}"
        "h1{font-size:18px;margin:0 0 6px;}p{font-size:13px;color:#94a3b8;margin:0 0 16px;}"
        "label{display:block;font-size:12px;color:#cbd5e1;margin:10px 0 4px;}"
        "input{width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid #334155;"
        "background:#0f172a;color:#f8fafc;font-size:14px;}"
        "button{width:100%;margin-top:18px;padding:12px;border:none;border-radius:10px;background:#38bdf8;"
        "color:#0b1120;font-size:15px;font-weight:600;cursor:pointer;}"
        "</style></head><body><div class='card'>"
        "<h1>🤖 AI 桌宠 Wi-Fi 配网</h1>"
        "<p>填写家庭 Wi-Fi 与运行 pet-core 的电脑局域网 IP，保存后自动重启连接。</p>"
        "<form method='POST' action='/save'>");

    html += F("<label>Wi-Fi 名称 (SSID)</label><input name='ssid' required value='");
    html += (cfg.wifi_ssid == "YOUR_WIFI_SSID" ? "" : cfg.wifi_ssid.c_str());
    html += F("' placeholder='输入 2.4GHz Wi-Fi 名称'>");

    html += F("<label>Wi-Fi 密码</label><input name='pass' type='password' value='");
    html += (cfg.wifi_password == "YOUR_WIFI_PASSWORD" ? "" : cfg.wifi_password.c_str());
    html += F("' placeholder='无密码可留空'>");

    html += F("<label>pet-core 服务器 IP</label><input name='host' required value='");
    html += cfg.core_host.c_str();
    html += F("' placeholder='例如 192.168.1.100'>");

    html += F("<label>端口</label><input name='port' type='number' value='");
    html += String(cfg.core_port);
    html += F("'>");

    html += F("<label>设备 ID</label><input name='device_id' value='");
    html += cfg.device_id.c_str();
    html += F("'>");

    html += F("<button type='submit'>保存并重启连接</button></form></div></body></html>");
    return html;
  }

  void run_captive_portal_forever(RuntimeConfig& cfg,
                                  const std::function<void()>& idle_tick) {
    uint64_t chip_mac = ESP.getEfuseMac();
    char ap_ssid[32];
    snprintf(ap_ssid, sizeof(ap_ssid), "AI-Pet-Setup-%04X",
             static_cast<unsigned int>(chip_mac & 0xFFFF));

    WiFi.mode(WIFI_AP);
    WiFi.softAP(ap_ssid);
    delay(100);
    const IPAddress ap_ip = WiFi.softAPIP();

    dns_.start(53, "*", ap_ip);

    server_.on("/", HTTP_GET, [this, &cfg]() {
      server_.send(200, "text/html; charset=utf-8", build_portal_html(cfg));
    });

    server_.on("/save", HTTP_POST, [this, &cfg]() {
      String body = server_.arg("plain");
      if (body.length() == 0) {
        // Fallback: reconstruct from parsed args
        body = "ssid=" + server_.arg("ssid") + "&pass=" + server_.arg("pass") +
               "&host=" + server_.arg("host") + "&port=" + server_.arg("port") +
               "&device_id=" + server_.arg("device_id");
      }
      RuntimeConfig updated = cfg;
      if (!parse_provisioning_form(body.c_str(), updated)) {
        server_.send(400, "text/plain; charset=utf-8", "请填写完整的 Wi-Fi 名称和服务器 IP");
        return;
      }
      save_config(updated);
      cfg = updated;
      server_.send(
          200,
          "text/html; charset=utf-8",
          "<!doctype html><meta charset='utf-8'><body style='background:#0b1120;color:#34d399;"
          "font-family:sans-serif;text-align:center;padding:40px;'>"
          "<h2>✅ 配网已保存！</h2><p>桌宠正在重启并连接 Wi-Fi，请切回原网络。</p></body>");
      delay(1200);
      ESP.restart();
    });

    // Captive portal catch-all redirect for iOS/Android/Windows automatic popup
    server_.onNotFound([this, ap_ip]() {
      server_.sendHeader("Location", String("http://") + ap_ip.toString() + "/", true);
      server_.send(302, "text/plain", "");
    });

    server_.begin();
    Serial.printf("[PORTAL] AP '%s' started! Connect phone and open http://%s/\n",
                  ap_ssid, ap_ip.toString().c_str());

    while (true) {
      dns_.processNextRequest();
      server_.handleClient();
      if (idle_tick) {
        idle_tick();
      }
      delay(10);
    }
  }

  DNSServer dns_;
  WebServer server_;
};

}  // namespace pet
