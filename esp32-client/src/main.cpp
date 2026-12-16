/**
 * AI Desktop Pet — ESP32-S3 Physical Desk Robot Firmware (`esp32_desk`)
 *
 * Connects over a single full-duplex WebSocket to `pet-core` (`/ws/pet`):
 * - Text JSON frames: hello, event (pet_head), intent, state_sync, abort, ping/pong, audio_start/end
 * - Binary frames: 16kHz / 16-bit / Mono PCM (20ms = 640B)
 * - Local rendering: 1:1 portable 8-emotion / 6-action vector eyes + 2-DOF MG90S cubic easing servos
 */

#include <Arduino.h>
#include <ESP32Servo.h>
#include <WebSocketsClient.h>
#include <WiFi.h>

#include "audio_i2s.h"
#include "display_driver.h"
#include "pet_animation.h"
#include "pet_config.h"
#include "pet_protocol.h"
#include "pet_runtime_config.h"
#include "servo_easing.h"
#include "wifi_portal.h"

namespace {

WebSocketsClient g_ws;
pet::WifiProvisioningPortal g_portal;
pet::RuntimeConfig g_cfg;
pet::PetAnimationEngine g_anim(pet::Emotion::Idle);
pet::ServoEasingPlanner g_servo_planner;
pet::AudioI2sEngine g_audio;
pet::DisplayDriver* g_display = nullptr;

Servo g_pitch_servo;
Servo g_yaw_servo;

bool g_ws_connected = false;
bool g_dnd_mode = false;
std::string g_active_l2_turn_id;
std::string g_active_audio_turn_id;

// Touch & PTT debounce state
bool g_last_touch = false;
unsigned long g_last_touch_ms = 0;
unsigned long g_last_tap_ms = 0;
bool g_ptt_active = false;
unsigned long g_last_ping_ms = 0;
unsigned long g_last_frame_ms = 0;

void send_text(const std::string& json) {
  if (!g_ws_connected) {
    return;
  }
  String payload(json.c_str());
  g_ws.sendTXT(payload);
}

void trigger_barge_in(const char* reason) {
  g_audio.flush_playback();
  if (!g_active_l2_turn_id.empty() || !g_active_audio_turn_id.empty()) {
    const std::string target =
        !g_active_l2_turn_id.empty() ? g_active_l2_turn_id : g_active_audio_turn_id;
    g_active_l2_turn_id.clear();
    g_active_audio_turn_id.clear();
    send_text(pet::build_abort_frame(target, reason));
  }
}

void on_ws_event(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED: {
      Serial.println("[WS] Connected to pet-core, sending hello...");
      g_ws_connected = true;
      g_last_ping_ms = millis();
      send_text(pet::build_hello_frame(
          g_cfg.device_id, PET_HAS_SCREEN, PET_SERVO_DOF, "pcm_16k"));
      break;
    }

    case WStype_DISCONNECTED: {
      Serial.println("[WS] Disconnected, flushing playback...");
      g_ws_connected = false;
      g_active_l2_turn_id.clear();
      g_active_audio_turn_id.clear();
      g_audio.flush_playback();
      g_anim.set_emotion(pet::Emotion::Idle);
      break;
    }

    case WStype_TEXT: {
      const std::string msg(reinterpret_cast<const char*>(payload), length);
      const pet::ParsedServerFrame frame = pet::parse_server_frame(msg);
      switch (frame.type) {
        case pet::ServerFrameType::HelloAck:
          Serial.printf("[WS] Handshake OK (session=%s)\n", frame.session_id.c_str());
          g_dnd_mode = frame.state.dnd_mode;
          g_anim.set_emotion(frame.state.current_emotion);
          break;

        case pet::ServerFrameType::StateSync:
          g_dnd_mode = frame.state.dnd_mode;
          if (g_active_l2_turn_id.empty()) {
            g_anim.set_emotion(frame.state.current_emotion);
          }
          break;

        case pet::ServerFrameType::Intent:
          g_anim.set_emotion(frame.intent.emotion);
          if (frame.intent.action != pet::Action::None) {
            g_anim.trigger_action(frame.intent.action);
            g_servo_planner.trigger_action(frame.intent.action);
          }
          if (frame.intent.source_layer == "L2") {
            if (frame.intent.is_final || frame.intent.aborted) {
              g_active_l2_turn_id.clear();
            } else if (!frame.intent.turn_id.empty()) {
              g_active_l2_turn_id = frame.intent.turn_id;
            }
          }
          break;

        case pet::ServerFrameType::AudioStart:
          g_active_audio_turn_id = frame.audio.turn_id;
          break;

        case pet::ServerFrameType::AudioEnd:
          if (frame.audio.reason == "aborted" || frame.audio.reason == "error") {
            g_audio.flush_playback();
          }
          g_active_audio_turn_id.clear();
          break;

        case pet::ServerFrameType::Ping:
          send_text(pet::build_pong_frame(frame.ts));
          break;

        case pet::ServerFrameType::Pong:
        case pet::ServerFrameType::AbortAck:
        case pet::ServerFrameType::Error:
        case pet::ServerFrameType::Unknown:
          break;
      }
      break;
    }

    case WStype_BIN: {
      if (!g_dnd_mode && !g_active_audio_turn_id.empty() && length > 0) {
        g_audio.enqueue_playback(payload, length);
      }
      break;
    }

    default:
      break;
  }
}

void poll_touch_and_ptt() {
  const unsigned long now = millis();

  // 1. Capacitive head touch sensor (single tap -> 0.7 happy, double tap -> 0.9 shy)
  const bool touched = digitalRead(PIN_TOUCH_HEAD) == HIGH;
  if (touched && !g_last_touch && (now - g_last_touch_ms) > 150) {
    g_last_touch_ms = now;
    const bool double_tap = (now - g_last_tap_ms) <= 380;
    g_last_tap_ms = double_tap ? 0 : now;
    const float intensity = double_tap ? 0.9f : 0.7f;
    Serial.printf("[TOUCH] pet_head intensity=%.2f\n", intensity);
    send_text(pet::build_pet_head_event(intensity, static_cast<int64_t>(now / 1000)));
  }
  g_last_touch = touched;

  // 2. Physical PTT button (active LOW on GPIO0 / BOOT)
  const bool ptt_pressed = digitalRead(PIN_PTT_BUTTON) == LOW;
  if (ptt_pressed && !g_ptt_active) {
    g_ptt_active = true;
    trigger_barge_in("user_barge_in");
    g_anim.set_emotion(pet::Emotion::Listening);
    send_text(pet::build_audio_start_frame("pcm_16k", PET_AUDIO_SAMPLE_RATE, 1, 20));
    Serial.println("[AUDIO] PTT started");
  } else if (!ptt_pressed && g_ptt_active) {
    g_ptt_active = false;
    send_text(pet::build_audio_end_frame("speech_end"));
    Serial.println("[AUDIO] PTT ended");
  }

  // Stream 20ms=640B 16kHz PCM mic frames while PTT is held
  if (g_ptt_active && g_ws_connected) {
    uint8_t mic_frame[PET_AUDIO_20MS_BYTES];
    const size_t n = g_audio.read_mic_frame(mic_frame);
    if (n > 0) {
      g_ws.sendBIN(mic_frame, n);
    }
  }
}

}  // namespace

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("\n=== AI Desktop Pet (ESP32-S3) Booting ===");

  pinMode(PIN_TOUCH_HEAD, INPUT);
  pinMode(PIN_PTT_BUTTON, INPUT_PULLUP);

  // Initialize display HAL
  g_display = pet::create_display_driver();
  if (g_display) {
    g_display->begin();
  }

  // Initialize 2-DOF servos when enabled
  if (PET_SERVO_DOF >= 2) {
    g_pitch_servo.setPeriodHertz(50);
    g_yaw_servo.setPeriodHertz(50);
    g_pitch_servo.attach(PIN_SERVO_PITCH, 500, 2400);
    g_yaw_servo.attach(PIN_SERVO_YAW, 500, 2400);
    g_pitch_servo.write(90);
    g_yaw_servo.write(90);
  }

  // Initialize I2S microphone & speaker
  if (!g_audio.begin()) {
    Serial.println("[AUDIO] I2S init failed (check wiring)");
  }

  // Connect Wi-Fi via NVS config or launch AP Captive Portal (`AI-Pet-Setup-XXXX`)
  g_anim.set_emotion(pet::Emotion::Thinking);
  g_portal.ensure_wifi_connected(g_cfg, []() {
    const unsigned long now = millis();
    if (g_display && now - g_last_frame_ms >= 40) {
      g_last_frame_ms = now;
      g_display->render(g_anim.step(0.04f), false, false);
    }
  });
  g_anim.set_emotion(pet::Emotion::Idle);

  // Connect single full-duplex WebSocket to pet-core
  Serial.printf("[WS] Connecting to ws://%s:%u%s (device=%s)\n",
                g_cfg.core_host.c_str(), g_cfg.core_port, PET_CORE_WS_PATH,
                g_cfg.device_id.c_str());
  g_ws.begin(g_cfg.core_host.c_str(), g_cfg.core_port, PET_CORE_WS_PATH);
  g_ws.onEvent(on_ws_event);
  g_ws.setReconnectInterval(3000);

  g_last_frame_ms = millis();
}

void loop() {
  g_ws.loop();
  poll_touch_and_ptt();
  g_audio.pump_playback();

  const unsigned long now = millis();

  // 15s WebSocket heartbeat
  if (g_ws_connected && (now - g_last_ping_ms) >= PET_HEARTBEAT_INTERVAL_MS) {
    g_last_ping_ms = now;
    send_text(pet::build_ping_frame(static_cast<int64_t>(now)));
  }

  // ~33fps animation + servo easing update
  if (now - g_last_frame_ms >= 30) {
    const float dt = static_cast<float>(now - g_last_frame_ms) / 1000.0f;
    g_last_frame_ms = now;

    const pet::PetRenderFrame frame = g_anim.step(dt);
    if (g_display) {
      g_display->render(frame, g_ws_connected, g_dnd_mode);
    }

    if (PET_SERVO_DOF >= 2) {
      const pet::ServoAngles angles = g_servo_planner.step(dt);
      g_pitch_servo.write(static_cast<int>(angles.pitch_deg));
      g_yaw_servo.write(static_cast<int>(angles.yaw_deg));
    }
  }
}
