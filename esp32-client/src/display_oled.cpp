#include "display_driver.h"

#if defined(PET_DISPLAY_OLED)

#include <Arduino.h>
#include <U8g2lib.h>
#include <Wire.h>
#include <cmath>

#include "pet_config.h"

namespace pet {
namespace {

class OledDisplayDriver final : public DisplayDriver {
 public:
  OledDisplayDriver() : u8g2_(U8G2_R0, U8X8_PIN_NONE) {}

  bool begin() override {
    Wire.begin(PIN_OLED_SDA, PIN_OLED_SCL);
    return u8g2_.begin();
  }

  void render(const PetRenderFrame& frame, bool connected, bool dnd_mode) override {
    u8g2_.clearBuffer();

    const int cx = 64 + static_cast<int>(frame.body_offset_x * 14.0f);
    const int cy = 32 + static_cast<int>(frame.body_offset_y * 10.0f);

    draw_eye(cx - 24, cy, frame.left_eye);
    draw_eye(cx + 24, cy, frame.right_eye);

    // Subtle status pixels in top-right corner
    if (connected) {
      u8g2_.drawDisc(123, 4, 2);
    } else {
      u8g2_.drawCircle(123, 4, 2);
    }
    if (dnd_mode) {
      u8g2_.drawFrame(114, 2, 5, 5);
    }

    u8g2_.sendBuffer();
  }

 private:
  void draw_eye(int x, int y, const EyePose& eye) {
    const int gx = x + static_cast<int>(eye.offset_x * 6.0f);
    const int gy = y + static_cast<int>(eye.offset_y * 5.0f);
    const int w = static_cast<int>(20.0f * eye.width_scale);
    const int h = std::max(3, static_cast<int>(24.0f * eye.openness));

    switch (eye.style) {
      case EyeStyle::ArcUp:
        u8g2_.drawRBox(gx - w / 2, gy - 3, w, 6, 3);
        break;
      case EyeStyle::HalfLid:
        u8g2_.drawRBox(gx - w / 2, gy - h / 2, w, h, 4);
        u8g2_.setDrawColor(0);
        u8g2_.drawBox(gx - w / 2 - 1, gy - h / 2 - 1, w + 2, h / 2);
        u8g2_.setDrawColor(1);
        break;
      case EyeStyle::Spiral:
        u8g2_.drawCircle(gx, gy, 9);
        u8g2_.drawCircle(gx, gy, 5);
        u8g2_.drawDisc(
            gx + static_cast<int>(std::cos(eye.spiral_angle) * 3.0f),
            gy + static_cast<int>(std::sin(eye.spiral_angle) * 3.0f),
            2);
        break;
      case EyeStyle::Capsule:
      default:
        u8g2_.drawRBox(gx - w / 2, gy - h / 2, w, h, 6);
        break;
    }
  }

  U8G2_SSD1306_128X64_NONAME_F_HW_I2C u8g2_;
};

}  // namespace

DisplayDriver* create_display_driver() {
  static OledDisplayDriver instance;
  return &instance;
}

}  // namespace pet

#endif  // PET_DISPLAY_OLED
