#include "servo_easing.h"

#include <algorithm>
#include <cmath>

namespace pet {
namespace {

constexpr float kPi = 3.14159265358979323846f;

float clampf(float v, float lo, float hi) {
  return std::max(lo, std::min(hi, v));
}

}  // namespace

ServoEasingPlanner::ServoEasingPlanner(ServoLimits limits) : limits_(limits) {
  current_.pitch_deg = limits_.pitch_center;
  current_.yaw_deg = limits_.yaw_center;
  start_ = current_;
  target_ = current_;
}

float ServoEasingPlanner::ease_in_out_cubic(float t) {
  const float x = clampf(t, 0.0f, 1.0f);
  if (x < 0.5f) {
    return 4.0f * x * x * x;
  }
  const float f = -2.0f * x + 2.0f;
  return 1.0f - (f * f * f) * 0.5f;
}

ServoAngles ServoEasingPlanner::clamp_angles(float pitch, float yaw) const {
  ServoAngles out;
  out.pitch_deg = clampf(pitch, limits_.pitch_min, limits_.pitch_max);
  out.yaw_deg = clampf(yaw, limits_.yaw_min, limits_.yaw_max);
  return out;
}

void ServoEasingPlanner::set_target(float pitch_deg,
                                    float yaw_deg,
                                    float duration_sec) {
  active_action_ = Action::None;
  start_ = current_;
  target_ = clamp_angles(pitch_deg, yaw_deg);
  elapsed_ = 0.0f;
  duration_ = std::max(0.01f, duration_sec);
}

void ServoEasingPlanner::trigger_action(Action action) {
  active_action_ = action;
  action_elapsed_ = 0.0f;
  switch (action) {
    case Action::Nod:
      action_duration_ = 0.65f;
      break;
    case Action::ShakeHead:
      action_duration_ = 0.75f;
      break;
    case Action::Bounce:
      action_duration_ = 0.55f;
      break;
    case Action::Wiggle:
      action_duration_ = 0.80f;
      break;
    case Action::SleepCurl:
      // Smoothly tilt head down into resting pose
      set_target(limits_.pitch_center + 20.0f, limits_.yaw_center, 0.80f);
      return;
    case Action::None:
      set_target(limits_.pitch_center, limits_.yaw_center, 0.35f);
      return;
  }
}

ServoAngles ServoEasingPlanner::step(float dt_sec) {
  const float dt = clampf(dt_sec, 0.0f, 0.1f);

  if (active_action_ != Action::None && action_duration_ > 0.0f) {
    action_elapsed_ += dt;
    const float p = clampf(action_elapsed_ / action_duration_, 0.0f, 1.0f);
    const float env = std::sin(p * kPi);  // smooth 0 -> 1 -> 0 envelope
    float pitch = limits_.pitch_center;
    float yaw = limits_.yaw_center;

    switch (active_action_) {
      case Action::Nod:
        pitch = limits_.pitch_center + 18.0f * std::sin(p * 2.0f * kPi) * env;
        break;
      case Action::ShakeHead:
        yaw = limits_.yaw_center + 28.0f * std::sin(p * 4.0f * kPi) * env;
        break;
      case Action::Bounce:
        pitch = limits_.pitch_center - 16.0f * std::sin(p * kPi);
        break;
      case Action::Wiggle:
        yaw = limits_.yaw_center + 18.0f * std::sin(p * 4.0f * kPi) * env;
        pitch = limits_.pitch_center + 8.0f * std::sin(p * 2.0f * kPi) * env;
        break;
      case Action::SleepCurl:
      case Action::None:
        break;
    }

    current_ = clamp_angles(pitch, yaw);
    if (p >= 1.0f) {
      active_action_ = Action::None;
      current_ = clamp_angles(limits_.pitch_center, limits_.yaw_center);
      start_ = current_;
      target_ = current_;
      elapsed_ = 0.0f;
      duration_ = 0.0f;
    }
    return current_;
  }

  if (duration_ > 0.0f && elapsed_ < duration_) {
    elapsed_ = std::min(elapsed_ + dt, duration_);
    const float k = ease_in_out_cubic(elapsed_ / duration_);
    current_ = clamp_angles(
        start_.pitch_deg + (target_.pitch_deg - start_.pitch_deg) * k,
        start_.yaw_deg + (target_.yaw_deg - start_.yaw_deg) * k);
  }
  return current_;
}

}  // namespace pet
