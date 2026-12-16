#pragma once

#include <cstdint>
#include <string>

namespace pet {

enum class Emotion : uint8_t {
  Idle = 0,
  Happy,
  Listening,
  Thinking,
  Sleepy,
  Dizzy,
  Surprised,
  Shy,
};

enum class Action : uint8_t {
  None = 0,
  Nod,
  ShakeHead,
  Bounce,
  Wiggle,
  SleepCurl,
};

enum class ServerFrameType : uint8_t {
  Unknown = 0,
  HelloAck,
  StateSync,
  Intent,
  AbortAck,
  AudioStart,
  AudioEnd,
  Pong,
  Ping,
  Error,
};

struct ParsedIntent {
  std::string turn_id;
  Emotion emotion = Emotion::Idle;
  Action action = Action::None;
  std::string speech_text;
  std::string source_layer;
  int seq = 0;
  bool is_final = false;
  bool aborted = false;
};

struct ParsedStateSync {
  Emotion current_emotion = Emotion::Idle;
  float energy = 100.0f;
  float affinity = 50.0f;
  bool dnd_mode = false;
};

struct ParsedAudioControl {
  std::string turn_id;
  std::string codec = "pcm_16k";
  std::string reason;
  int sample_rate = 16000;
  int channels = 1;
  int frame_ms = 20;
};

struct ParsedServerFrame {
  ServerFrameType type = ServerFrameType::Unknown;
  ParsedIntent intent;
  ParsedStateSync state;
  ParsedAudioControl audio;
  std::string session_id;
  std::string error_code;
  int heartbeat_interval_sec = 15;
  int64_t ts = 0;
};

// Enum string conversions aligned 1:1 with docs/design/protocol.md
const char* emotion_to_str(Emotion emotion);
const char* action_to_str(Action action);
Emotion parse_emotion(const std::string& s, Emotion fallback = Emotion::Idle);
Action parse_action(const std::string& s, Action fallback = Action::None);

// Outbound Client -> Core JSON frame builders
std::string build_hello_frame(const std::string& device_id,
                              bool has_screen,
                              int servo_dof,
                              const std::string& audio_codec = "pcm_16k");

std::string build_pet_head_event(float intensity,
                                 int64_t timestamp_sec,
                                 const std::string& source = "touch_sensor");

std::string build_shake_event(float intensity,
                              const std::string& reason,
                              int64_t timestamp_sec,
                              const std::string& source = "imu_6axis");

std::string build_abort_frame(const std::string& turn_id,
                              const std::string& reason = "user_barge_in");

std::string build_ping_frame(int64_t ts_ms);
std::string build_pong_frame(int64_t ts_ms);

std::string build_audio_start_frame(const std::string& codec = "pcm_16k",
                                    int sample_rate = 16000,
                                    int channels = 1,
                                    int frame_ms = 20);

std::string build_audio_end_frame(const std::string& reason = "speech_end");

// Inbound Core -> Client JSON frame parser (zero external dependencies)
ParsedServerFrame parse_server_frame(const std::string& json);

}  // namespace pet
