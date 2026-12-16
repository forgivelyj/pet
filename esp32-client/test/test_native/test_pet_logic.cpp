#include <cassert>
#include <cmath>
#include <cstdint>
#include <iostream>
#include <string>
#include <vector>

#include "audio_ring_buffer.h"
#include "pet_animation.h"
#include "pet_protocol.h"
#include "pet_runtime_config.h"
#include "servo_easing.h"

using namespace pet;

namespace {

void test_protocol_builders_and_parsers() {
  const std::string hello = build_hello_frame("esp32_desk_01", true, 2, "pcm_16k");
  assert(hello.find("\"type\":\"hello\"") != std::string::npos);
  assert(hello.find("\"profile\":\"esp32_desk\"") != std::string::npos);
  assert(hello.find("\"servo_dof\":2") != std::string::npos);
  assert(hello.find("\"audio_in\":\"pcm_16k\"") != std::string::npos);

  const std::string pet_evt = build_pet_head_event(0.7f, 1765768800, "touch_sensor");
  assert(pet_evt.find("\"name\":\"pet_head\"") != std::string::npos);
  assert(pet_evt.find("\"source\":\"touch_sensor\"") != std::string::npos);
  assert(pet_evt.find("0.70") != std::string::npos);

  const std::string abort_msg = build_abort_frame("t_001", "user_barge_in");
  assert(abort_msg.find("\"type\":\"abort\"") != std::string::npos);
  assert(abort_msg.find("\"turn_id\":\"t_001\"") != std::string::npos);

  // Parse hello_ack
  const auto ack = parse_server_frame(
      R"({"type":"hello_ack","session_id":"sess_esp_1","heartbeat_interval_sec":15,"state":{"current_emotion":"happy","energy":95.5,"affinity":62.0,"dnd_mode":true}})");
  assert(ack.type == ServerFrameType::HelloAck);
  assert(ack.session_id == "sess_esp_1");
  assert(ack.heartbeat_interval_sec == 15);
  assert(ack.state.current_emotion == Emotion::Happy);
  assert(ack.state.dnd_mode == true);
  assert(std::abs(ack.state.energy - 95.5f) < 0.01f);

  // Parse L2 intent
  const auto intent = parse_server_frame(
      R"({"type":"intent","turn_id":"t_99","emotion":"shy","action":"wiggle","speech_text":"辛苦啦","is_final":false,"seq":1,"source_layer":"L2","aborted":false})");
  assert(intent.type == ServerFrameType::Intent);
  assert(intent.intent.turn_id == "t_99");
  assert(intent.intent.emotion == Emotion::Shy);
  assert(intent.intent.action == Action::Wiggle);
  assert(intent.intent.speech_text == "辛苦啦");
  assert(intent.intent.source_layer == "L2");
  assert(intent.intent.seq == 1);
  assert(!intent.intent.is_final);
  assert(!intent.intent.aborted);

  // Parse audio_start & audio_end
  const auto a_start = parse_server_frame(
      R"({"type":"audio_start","turn_id":"t_99","codec":"pcm_16k","sample_rate":16000,"channels":1,"frame_ms":20})");
  assert(a_start.type == ServerFrameType::AudioStart);
  assert(a_start.audio.turn_id == "t_99");
  assert(a_start.audio.frame_ms == 20);

  const auto a_end = parse_server_frame(
      R"({"type":"audio_end","turn_id":"t_99","reason":"aborted"})");
  assert(a_end.type == ServerFrameType::AudioEnd);
  assert(a_end.audio.reason == "aborted");

  std::cout << "[PASS] test_protocol_builders_and_parsers\n";
}

void test_animation_all_emotions_and_actions() {
  PetAnimationEngine anim(Emotion::Idle);

  const Emotion all_emotions[] = {
      Emotion::Idle,   Emotion::Happy,     Emotion::Listening, Emotion::Thinking,
      Emotion::Sleepy, Emotion::Dizzy,     Emotion::Surprised, Emotion::Shy,
  };
  for (Emotion emo : all_emotions) {
    anim.set_emotion(emo);
    PetRenderFrame f;
    for (int i = 0; i < 15; ++i) {
      f = anim.step(0.03f);
    }
    assert(f.emotion == emo);
    if (emo == Emotion::Happy) assert(f.left_eye.style == EyeStyle::ArcUp);
    if (emo == Emotion::Dizzy) assert(f.left_eye.style == EyeStyle::Spiral);
    if (emo == Emotion::Sleepy) assert(f.left_eye.style == EyeStyle::HalfLid);
  }

  // Trigger action and verify it settles back cleanly to Action::None
  anim.trigger_action(Action::Bounce);
  assert(anim.active_action() == Action::Bounce);
  for (int i = 0; i < 30; ++i) {
    anim.step(0.03f);
  }
  assert(anim.active_action() == Action::None);

  std::cout << "[PASS] test_animation_all_emotions_and_actions\n";
}

void test_servo_cubic_easing_and_safety_limits() {
  ServoLimits limits;
  ServoEasingPlanner planner(limits);

  // Verify cubic easing endpoints & monotonicity
  assert(std::abs(ServoEasingPlanner::ease_in_out_cubic(0.0f) - 0.0f) < 1e-5f);
  assert(std::abs(ServoEasingPlanner::ease_in_out_cubic(0.5f) - 0.5f) < 1e-5f);
  assert(std::abs(ServoEasingPlanner::ease_in_out_cubic(1.0f) - 1.0f) < 1e-5f);

  // Extreme out-of-range targets must be safely clamped
  planner.set_target(180.0f, 0.0f, 0.2f);
  ServoAngles a;
  for (int i = 0; i < 20; ++i) {
    a = planner.step(0.02f);
    assert(a.pitch_deg >= limits.pitch_min && a.pitch_deg <= limits.pitch_max);
    assert(a.yaw_deg >= limits.yaw_min && a.yaw_deg <= limits.yaw_max);
  }
  assert(std::abs(a.pitch_deg - limits.pitch_max) < 0.01f);
  assert(std::abs(a.yaw_deg - limits.yaw_min) < 0.01f);

  // Action motion stays within safe limits and returns to center
  planner.trigger_action(Action::ShakeHead);
  for (int i = 0; i < 40; ++i) {
    a = planner.step(0.025f);
    assert(a.pitch_deg >= limits.pitch_min && a.pitch_deg <= limits.pitch_max);
    assert(a.yaw_deg >= limits.yaw_min && a.yaw_deg <= limits.yaw_max);
  }
  assert(!planner.is_busy());
  assert(std::abs(a.yaw_deg - limits.yaw_center) < 0.01f);

  std::cout << "[PASS] test_servo_cubic_easing_and_safety_limits\n";
}

void test_audio_ring_buffer_and_rms() {
  AudioRingBuffer ring(1280);  // 2x 20ms frames
  std::vector<uint8_t> frame1(640, 0x11);
  std::vector<uint8_t> frame2(640, 0x22);
  std::vector<uint8_t> out(640, 0x00);

  assert(ring.write(frame1.data(), frame1.size()) == 640);
  assert(ring.write(frame2.data(), frame2.size()) == 640);
  assert(ring.available() == 1280);
  assert(ring.free_space() == 0);

  // Read first frame, then write again to verify wrap-around
  assert(ring.read(out.data(), out.size()) == 640);
  assert(out[0] == 0x11 && out[639] == 0x11);
  assert(ring.write(frame1.data(), frame1.size()) == 640);
  assert(ring.available() == 1280);

  // Instant barge-in flush
  ring.flush();
  assert(ring.empty());
  assert(ring.available() == 0);

  // RMS check: silence == 0, non-zero sine > 1000
  std::vector<uint8_t> silence(640, 0);
  assert(compute_pcm16_rms(silence.data(), silence.size()) == 0.0f);

  std::vector<uint8_t> tone(640, 0);
  for (size_t i = 0; i < 320; ++i) {
    int16_t s = static_cast<int16_t>(6000.0 * std::sin(2.0 * 3.14159265 * 440.0 * i / 16000.0));
    tone[i * 2] = static_cast<uint8_t>(s & 0xFF);
    tone[i * 2 + 1] = static_cast<uint8_t>((s >> 8) & 0xFF);
  }
  const float rms = compute_pcm16_rms(tone.data(), tone.size());
  assert(rms > 4000.0f && rms < 4500.0f);

  std::cout << "[PASS] test_audio_ring_buffer_and_rms\n";
}

void test_runtime_config_and_portal_form() {
  RuntimeConfig cfg;
  cfg.wifi_ssid = "YOUR_WIFI_SSID";
  assert(!is_provisioned(cfg));

  assert(url_decode("My+Home%20WiFi%21") == "My Home WiFi!");

  // Valid form with Chinese UTF-8 SSID, password with space, custom host/port/id
  const std::string form =
      "ssid=%E6%88%91%E7%9A%84WiFi&pass=pass+123%23&host=192.168.31.88&port=8765&device_id=desk_robot_02";
  assert(parse_provisioning_form(form, cfg));
  assert(is_provisioned(cfg));
  assert(cfg.wifi_ssid == "我的WiFi");
  assert(cfg.wifi_password == "pass 123#");
  assert(cfg.core_host == "192.168.31.88");
  assert(cfg.core_port == 8765);
  assert(cfg.device_id == "desk_robot_02");

  // Missing required host should fail without mutating valid config
  RuntimeConfig before = cfg;
  assert(!parse_provisioning_form("ssid=OnlySsid&pass=123", cfg));
  assert(cfg.wifi_ssid == before.wifi_ssid);
  assert(cfg.core_host == before.core_host);

  std::cout << "[PASS] test_runtime_config_and_portal_form\n";
}

}  // namespace

int main() {
  test_protocol_builders_and_parsers();
  test_animation_all_emotions_and_actions();
  test_servo_cubic_easing_and_safety_limits();
  test_audio_ring_buffer_and_rms();
  test_runtime_config_and_portal_form();
  std::cout << "All 5 ESP32 C++17 native unit tests passed!\n";
  return 0;
}
