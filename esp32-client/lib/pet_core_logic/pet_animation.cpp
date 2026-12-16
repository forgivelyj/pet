#include "pet_animation.h"

#include <algorithm>
#include <cmath>

namespace pet {
namespace {

constexpr float kPi = 3.14159265358979323846f;

float clampf(float v, float lo, float hi) {
  return std::max(lo, std::min(hi, v));
}

float action_duration_sec(Action action) {
  switch (action) {
    case Action::Nod:
      return 0.65f;
    case Action::ShakeHead:
      return 0.75f;
    case Action::Bounce:
      return 0.60f;
    case Action::Wiggle:
      return 0.80f;
    case Action::SleepCurl:
      return 0.90f;
    case Action::None:
      return 0.0f;
  }
  return 0.0f;
}

}  // namespace

PetAnimationEngine::PetAnimationEngine(Emotion initial) : emotion_(initial) {}

void PetAnimationEngine::set_emotion(Emotion emotion) { emotion_ = emotion; }

void PetAnimationEngine::trigger_action(Action action) {
  active_action_ = action;
  action_elapsed_ = 0.0f;
  action_duration_ = action_duration_sec(action);
}

PetRenderFrame PetAnimationEngine::step(float dt_sec) {
  const float dt = clampf(dt_sec, 0.0f, 0.1f);
  time_sec_ += dt;

  // Advance one-shot action
  float action_dx = 0.0f;
  float action_dy = 0.0f;
  if (active_action_ != Action::None && action_duration_ > 0.0f) {
    action_elapsed_ += dt;
    float p = clampf(action_elapsed_ / action_duration_, 0.0f, 1.0f);
    switch (active_action_) {
      case Action::Nod:
        action_dy = 0.18f * std::sin(p * 2.0f * kPi) * (1.0f - 0.3f * p);
        break;
      case Action::ShakeHead:
        action_dx = 0.22f * std::sin(p * 4.0f * kPi) * (1.0f - p);
        break;
      case Action::Bounce:
        action_dy = -0.26f * std::sin(p * kPi);
        break;
      case Action::Wiggle:
        action_dx = 0.14f * std::sin(p * 4.0f * kPi) * (1.0f - 0.4f * p);
        break;
      case Action::SleepCurl:
        action_dy = 0.12f * std::sin(p * 0.5f * kPi);
        break;
      case Action::None:
        break;
    }
    if (p >= 1.0f) {
      active_action_ = Action::None;
      action_elapsed_ = 0.0f;
      action_duration_ = 0.0f;
    }
  }

  // Natural auto-blink (disabled during dizzy/sleepy)
  float blink_scale = 1.0f;
  if (emotion_ != Emotion::Sleepy && emotion_ != Emotion::Dizzy) {
    if (!blinking_ && time_sec_ >= next_blink_sec_) {
      blinking_ = true;
      blink_progress_ = 0.0f;
    }
    if (blinking_) {
      blink_progress_ += dt / 0.16f;
      if (blink_progress_ >= 1.0f) {
        blinking_ = false;
        next_blink_sec_ = time_sec_ + 3.0f + std::fmod(time_sec_ * 1.37f, 2.2f);
      } else {
        blink_scale = std::abs(std::cos(blink_progress_ * kPi));
      }
    }
  }

  // Target emotion pose
  EyeStyle style = EyeStyle::Capsule;
  float target_open = 1.0f;
  float target_blush = 0.0f;
  float gaze_x = 0.15f * std::sin(time_sec_ * 0.6f);
  float gaze_y = 0.0f;
  float r = 96.0f, g = 165.0f, b = 250.0f;  // calm sky blue

  switch (emotion_) {
    case Emotion::Idle:
      break;
    case Emotion::Happy:
      style = EyeStyle::ArcUp;
      target_open = 0.95f;
      target_blush = 0.75f;
      r = 52.0f;
      g = 211.0f;
      b = 153.0f;  // emerald glow
      break;
    case Emotion::Listening:
      target_open = 1.10f;
      gaze_x = 0.0f;
      r = 56.0f;
      g = 189.0f;
      b = 248.0f;
      break;
    case Emotion::Thinking:
      target_open = 0.90f;
      gaze_x = 0.45f * std::sin(time_sec_ * 1.8f);
      gaze_y = -0.35f;
      r = 167.0f;
      g = 139.0f;
      b = 250.0f;  // violet
      break;
    case Emotion::Sleepy:
      style = EyeStyle::HalfLid;
      target_open = 0.28f;
      gaze_x = 0.0f;
      gaze_y = 0.25f;
      r = 129.0f;
      g = 140.0f;
      b = 248.0f;
      break;
    case Emotion::Dizzy:
      style = EyeStyle::Spiral;
      target_open = 1.0f;
      r = 251.0f;
      g = 191.0f;
      b = 36.0f;  // amber
      break;
    case Emotion::Surprised:
      target_open = 1.25f;
      gaze_x = 0.0f;
      r = 251.0f;
      g = 146.0f;
      b = 60.0f;
      break;
    case Emotion::Shy:
      style = EyeStyle::HalfLid;
      target_open = 0.72f;
      target_blush = 1.0f;
      gaze_x = 0.25f * std::sin(time_sec_ * 1.4f);
      r = 244.0f;
      g = 114.0f;
      b = 182.0f;  // rose pink
      break;
  }

  const float lerp_k = 1.0f - std::exp(-10.0f * dt);
  current_openness_ += (target_open - current_openness_) * lerp_k;
  current_blush_ += (target_blush - current_blush_) * lerp_k;

  PetRenderFrame frame;
  frame.emotion = emotion_;
  frame.active_action = active_action_;
  frame.time_sec = time_sec_;
  frame.body_offset_x = action_dx;
  frame.body_offset_y = 0.04f * std::sin(time_sec_ * 2.2f) + action_dy;
  frame.blush_alpha = current_blush_;
  frame.accent_r = r;
  frame.accent_g = g;
  frame.accent_b = b;

  EyePose eye;
  eye.style = style;
  eye.openness = clampf(current_openness_ * blink_scale, 0.05f, 1.3f);
  eye.width_scale = (emotion_ == Emotion::Surprised) ? 1.12f : 1.0f;
  eye.offset_x = gaze_x;
  eye.offset_y = gaze_y;
  eye.spiral_angle = time_sec_ * 7.0f;

  frame.left_eye = eye;
  frame.right_eye = eye;
  frame.right_eye.spiral_angle = -eye.spiral_angle;
  return frame;
}

}  // namespace pet
