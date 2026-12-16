#pragma once

#include "pet_protocol.h"

namespace pet {

enum class EyeStyle : uint8_t {
  Capsule = 0,  // idle, listening, thinking, surprised
  ArcUp,        // happy (^ ^)
  HalfLid,      // sleepy / shy
  Spiral,       // dizzy (@ @)
};

struct EyePose {
  EyeStyle style = EyeStyle::Capsule;
  float openness = 1.0f;    // 0.0 (closed) .. 1.25 (surprised wide)
  float width_scale = 1.0f;
  float offset_x = 0.0f;    // -1.0 .. 1.0 normalized gaze
  float offset_y = 0.0f;    // -1.0 .. 1.0 normalized gaze
  float spiral_angle = 0.0f;
};

struct PetRenderFrame {
  Emotion emotion = Emotion::Idle;
  Action active_action = Action::None;
  EyePose left_eye;
  EyePose right_eye;
  float body_offset_x = 0.0f;  // normalized -1..1
  float body_offset_y = 0.0f;  // breathing + bounce
  float blush_alpha = 0.0f;    // 0..1 (happy / shy)
  float accent_r = 96.0f;
  float accent_g = 165.0f;
  float accent_b = 250.0f;
  float time_sec = 0.0f;
};

// 1:1 portable C++ vector-eye & body animation controller (matches pc-client/src/renderer/animations.ts)
class PetAnimationEngine {
 public:
  explicit PetAnimationEngine(Emotion initial = Emotion::Idle);

  void set_emotion(Emotion emotion);
  void trigger_action(Action action);
  PetRenderFrame step(float dt_sec);

  Emotion emotion() const { return emotion_; }
  Action active_action() const { return active_action_; }

 private:
  Emotion emotion_ = Emotion::Idle;
  Action active_action_ = Action::None;
  float action_elapsed_ = 0.0f;
  float action_duration_ = 0.0f;
  float time_sec_ = 0.0f;
  float next_blink_sec_ = 3.2f;
  float blink_progress_ = 0.0f;
  bool blinking_ = false;
  float current_openness_ = 1.0f;
  float current_blush_ = 0.0f;
};

}  // namespace pet
