#pragma once

#include "pet_protocol.h"

namespace pet {

struct ServoLimits {
  float pitch_center = 90.0f;
  float pitch_min = 60.0f;
  float pitch_max = 120.0f;
  float yaw_center = 90.0f;
  float yaw_min = 45.0f;
  float yaw_max = 135.0f;
};

struct ServoAngles {
  float pitch_deg = 90.0f;
  float yaw_deg = 90.0f;
};

// 2-DOF (Pitch/Yaw) Cubic Easing motion planner for MG90S / SG90 desk robot servos.
// Never lets mechanical angles exceed safe limits.
class ServoEasingPlanner {
 public:
  explicit ServoEasingPlanner(ServoLimits limits = ServoLimits{});

  void trigger_action(Action action);
  void set_target(float pitch_deg, float yaw_deg, float duration_sec = 0.35f);
  ServoAngles step(float dt_sec);

  ServoAngles current() const { return current_; }
  bool is_busy() const { return active_action_ != Action::None || elapsed_ < duration_; }

  static float ease_in_out_cubic(float t);

 private:
  ServoLimits limits_;
  ServoAngles current_;
  ServoAngles start_;
  ServoAngles target_;
  float elapsed_ = 0.0f;
  float duration_ = 0.0f;
  Action active_action_ = Action::None;
  float action_elapsed_ = 0.0f;
  float action_duration_ = 0.0f;

  ServoAngles clamp_angles(float pitch, float yaw) const;
};

}  // namespace pet
