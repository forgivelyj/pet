#include "pet_protocol.h"

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <sstream>

namespace pet {
namespace {

std::string escape_json(const std::string& input) {
  std::string out;
  out.reserve(input.size() + 8);
  for (char c : input) {
    switch (c) {
      case '"':
        out += "\\\"";
        break;
      case '\\':
        out += "\\\\";
        break;
      case '\n':
        out += "\\n";
        break;
      case '\r':
        out += "\\r";
        break;
      case '\t':
        out += "\\t";
        break;
      default:
        out.push_back(c);
        break;
    }
  }
  return out;
}

std::string to_lower_copy(const std::string& s) {
  std::string out = s;
  std::transform(out.begin(), out.end(), out.begin(), [](unsigned char ch) {
    return static_cast<char>(std::tolower(ch));
  });
  return out;
}

size_t find_key_value_start(const std::string& json, const std::string& key) {
  const std::string needle = "\"" + key + "\"";
  size_t pos = 0;
  while ((pos = json.find(needle, pos)) != std::string::npos) {
    size_t colon = json.find(':', pos + needle.size());
    if (colon == std::string::npos) {
      return std::string::npos;
    }
    size_t val = colon + 1;
    while (val < json.size() &&
           (json[val] == ' ' || json[val] == '\t' || json[val] == '\r' ||
            json[val] == '\n')) {
      ++val;
    }
    if (val < json.size()) {
      return val;
    }
    pos += needle.size();
  }
  return std::string::npos;
}

bool extract_string(const std::string& json,
                    const std::string& key,
                    std::string& out) {
  size_t pos = find_key_value_start(json, key);
  if (pos == std::string::npos || json[pos] != '"') {
    return false;
  }
  ++pos;
  std::string result;
  while (pos < json.size()) {
    char c = json[pos++];
    if (c == '"') {
      out = result;
      return true;
    }
    if (c == '\\' && pos < json.size()) {
      char next = json[pos++];
      switch (next) {
        case '"':
          result.push_back('"');
          break;
        case '\\':
          result.push_back('\\');
          break;
        case 'n':
          result.push_back('\n');
          break;
        case 'r':
          result.push_back('\r');
          break;
        case 't':
          result.push_back('\t');
          break;
        default:
          result.push_back(next);
          break;
      }
    } else {
      result.push_back(c);
    }
  }
  return false;
}

bool extract_bool(const std::string& json, const std::string& key, bool& out) {
  size_t pos = find_key_value_start(json, key);
  if (pos == std::string::npos) {
    return false;
  }
  if (json.compare(pos, 4, "true") == 0) {
    out = true;
    return true;
  }
  if (json.compare(pos, 5, "false") == 0) {
    out = false;
    return true;
  }
  return false;
}

bool extract_int64(const std::string& json,
                   const std::string& key,
                   int64_t& out) {
  size_t pos = find_key_value_start(json, key);
  if (pos == std::string::npos) {
    return false;
  }
  char* endptr = nullptr;
  long long parsed = std::strtoll(json.c_str() + pos, &endptr, 10);
  if (endptr == json.c_str() + pos) {
    return false;
  }
  out = static_cast<int64_t>(parsed);
  return true;
}

bool extract_float(const std::string& json,
                   const std::string& key,
                   float& out) {
  size_t pos = find_key_value_start(json, key);
  if (pos == std::string::npos) {
    return false;
  }
  char* endptr = nullptr;
  float parsed = std::strtof(json.c_str() + pos, &endptr);
  if (endptr == json.c_str() + pos) {
    return false;
  }
  out = parsed;
  return true;
}

}  // namespace

const char* emotion_to_str(Emotion emotion) {
  switch (emotion) {
    case Emotion::Idle:
      return "idle";
    case Emotion::Happy:
      return "happy";
    case Emotion::Listening:
      return "listening";
    case Emotion::Thinking:
      return "thinking";
    case Emotion::Sleepy:
      return "sleepy";
    case Emotion::Dizzy:
      return "dizzy";
    case Emotion::Surprised:
      return "surprised";
    case Emotion::Shy:
      return "shy";
  }
  return "idle";
}

const char* action_to_str(Action action) {
  switch (action) {
    case Action::None:
      return "none";
    case Action::Nod:
      return "nod";
    case Action::ShakeHead:
      return "shake_head";
    case Action::Bounce:
      return "bounce";
    case Action::Wiggle:
      return "wiggle";
    case Action::SleepCurl:
      return "sleep_curl";
  }
  return "none";
}

Emotion parse_emotion(const std::string& s, Emotion fallback) {
  const std::string low = to_lower_copy(s);
  if (low == "idle") return Emotion::Idle;
  if (low == "happy") return Emotion::Happy;
  if (low == "listening") return Emotion::Listening;
  if (low == "thinking") return Emotion::Thinking;
  if (low == "sleepy") return Emotion::Sleepy;
  if (low == "dizzy") return Emotion::Dizzy;
  if (low == "surprised") return Emotion::Surprised;
  if (low == "shy") return Emotion::Shy;
  return fallback;
}

Action parse_action(const std::string& s, Action fallback) {
  const std::string low = to_lower_copy(s);
  if (low == "none") return Action::None;
  if (low == "nod") return Action::Nod;
  if (low == "shake_head") return Action::ShakeHead;
  if (low == "bounce") return Action::Bounce;
  if (low == "wiggle") return Action::Wiggle;
  if (low == "sleep_curl") return Action::SleepCurl;
  return fallback;
}

std::string build_hello_frame(const std::string& device_id,
                              bool has_screen,
                              int servo_dof,
                              const std::string& audio_codec) {
  std::ostringstream os;
  os << "{\"type\":\"hello\""
     << ",\"protocol_version\":\"1.0\""
     << ",\"device_id\":\"" << escape_json(device_id) << "\""
     << ",\"profile\":\"esp32_desk\""
     << ",\"capabilities\":{"
     << "\"audio_in\":\"" << escape_json(audio_codec) << "\""
     << ",\"audio_out\":\"" << escape_json(audio_codec) << "\""
     << ",\"screen\":" << (has_screen ? "true" : "false")
     << ",\"servo_dof\":" << servo_dof
     << ",\"tools\":[]"
     << ",\"driving_mode_capable\":false"
     << "}}";
  return os.str();
}

std::string build_pet_head_event(float intensity,
                                 int64_t timestamp_sec,
                                 const std::string& source) {
  char buf[32];
  std::snprintf(buf, sizeof(buf), "%.2f", intensity);
  std::ostringstream os;
  os << "{\"type\":\"event\""
     << ",\"name\":\"pet_head\""
     << ",\"source\":\"" << escape_json(source) << "\""
     << ",\"payload\":{\"intensity\":" << buf << ",\"text\":null}"
     << ",\"timestamp\":" << timestamp_sec << "}";
  return os.str();
}

std::string build_shake_event(float intensity,
                              const std::string& reason,
                              int64_t timestamp_sec,
                              const std::string& source) {
  char buf[32];
  std::snprintf(buf, sizeof(buf), "%.2f", intensity);
  std::ostringstream os;
  os << "{\"type\":\"event\""
     << ",\"name\":\"shake\""
     << ",\"source\":\"" << escape_json(source) << "\""
     << ",\"payload\":{\"intensity\":" << buf
     << ",\"reason\":\"" << escape_json(reason) << "\"}"
     << ",\"timestamp\":" << timestamp_sec << "}";
  return os.str();
}

std::string build_abort_frame(const std::string& turn_id,
                              const std::string& reason) {
  std::ostringstream os;
  os << "{\"type\":\"abort\",\"turn_id\":";
  if (turn_id.empty()) {
    os << "null";
  } else {
    os << "\"" << escape_json(turn_id) << "\"";
  }
  os << ",\"reason\":\"" << escape_json(reason) << "\"}";
  return os.str();
}

std::string build_ping_frame(int64_t ts_ms) {
  std::ostringstream os;
  os << "{\"type\":\"ping\",\"ts\":" << ts_ms << "}";
  return os.str();
}

std::string build_pong_frame(int64_t ts_ms) {
  std::ostringstream os;
  os << "{\"type\":\"pong\",\"ts\":" << ts_ms << "}";
  return os.str();
}

std::string build_audio_start_frame(const std::string& codec,
                                    int sample_rate,
                                    int channels,
                                    int frame_ms) {
  std::ostringstream os;
  os << "{\"type\":\"audio_start\""
     << ",\"turn_id\":null"
     << ",\"codec\":\"" << escape_json(codec) << "\""
     << ",\"sample_rate\":" << sample_rate
     << ",\"channels\":" << channels
     << ",\"frame_ms\":" << frame_ms << "}";
  return os.str();
}

std::string build_audio_end_frame(const std::string& reason) {
  std::ostringstream os;
  os << "{\"type\":\"audio_end\",\"turn_id\":null,\"reason\":\""
     << escape_json(reason) << "\"}";
  return os.str();
}

ParsedServerFrame parse_server_frame(const std::string& json) {
  ParsedServerFrame out;
  std::string type_str;
  if (!extract_string(json, "type", type_str)) {
    return out;
  }

  if (type_str == "hello_ack") {
    out.type = ServerFrameType::HelloAck;
    extract_string(json, "session_id", out.session_id);
    int64_t hb = 15;
    if (extract_int64(json, "heartbeat_interval_sec", hb)) {
      out.heartbeat_interval_sec = static_cast<int>(hb);
    }
    std::string emo;
    if (extract_string(json, "current_emotion", emo)) {
      out.state.current_emotion = parse_emotion(emo);
    }
    extract_float(json, "energy", out.state.energy);
    extract_float(json, "affinity", out.state.affinity);
    extract_bool(json, "dnd_mode", out.state.dnd_mode);
    return out;
  }

  if (type_str == "state_sync") {
    out.type = ServerFrameType::StateSync;
    std::string emo;
    if (extract_string(json, "current_emotion", emo)) {
      out.state.current_emotion = parse_emotion(emo);
    }
    extract_float(json, "energy", out.state.energy);
    extract_float(json, "affinity", out.state.affinity);
    extract_bool(json, "dnd_mode", out.state.dnd_mode);
    return out;
  }

  if (type_str == "intent") {
    out.type = ServerFrameType::Intent;
    extract_string(json, "turn_id", out.intent.turn_id);
    std::string emo;
    if (extract_string(json, "emotion", emo)) {
      out.intent.emotion = parse_emotion(emo);
    }
    std::string act;
    if (extract_string(json, "action", act)) {
      out.intent.action = parse_action(act);
    }
    extract_string(json, "speech_text", out.intent.speech_text);
    extract_string(json, "source_layer", out.intent.source_layer);
    int64_t seq = 0;
    if (extract_int64(json, "seq", seq)) {
      out.intent.seq = static_cast<int>(seq);
    }
    extract_bool(json, "is_final", out.intent.is_final);
    extract_bool(json, "aborted", out.intent.aborted);
    return out;
  }

  if (type_str == "audio_start") {
    out.type = ServerFrameType::AudioStart;
    extract_string(json, "turn_id", out.audio.turn_id);
    extract_string(json, "codec", out.audio.codec);
    int64_t sr = 16000;
    if (extract_int64(json, "sample_rate", sr)) {
      out.audio.sample_rate = static_cast<int>(sr);
    }
    int64_t ch = 1;
    if (extract_int64(json, "channels", ch)) {
      out.audio.channels = static_cast<int>(ch);
    }
    int64_t fm = 20;
    if (extract_int64(json, "frame_ms", fm)) {
      out.audio.frame_ms = static_cast<int>(fm);
    }
    return out;
  }

  if (type_str == "audio_end") {
    out.type = ServerFrameType::AudioEnd;
    extract_string(json, "turn_id", out.audio.turn_id);
    extract_string(json, "reason", out.audio.reason);
    return out;
  }

  if (type_str == "abort_ack") {
    out.type = ServerFrameType::AbortAck;
    extract_string(json, "turn_id", out.intent.turn_id);
    return out;
  }

  if (type_str == "pong") {
    out.type = ServerFrameType::Pong;
    extract_int64(json, "ts", out.ts);
    return out;
  }

  if (type_str == "ping") {
    out.type = ServerFrameType::Ping;
    extract_int64(json, "ts", out.ts);
    return out;
  }

  if (type_str == "error") {
    out.type = ServerFrameType::Error;
    extract_string(json, "code", out.error_code);
    return out;
  }

  return out;
}

}  // namespace pet
