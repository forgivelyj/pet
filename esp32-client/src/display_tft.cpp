#include "display_driver.h"

#if defined(PET_DISPLAY_ST7789)

#include <Adafruit_GFX.h>
#include <Adafruit_ST7789.h>
#include <Arduino.h>
#include <SPI.h>
#include <cmath>

#include "pet_config.h"

namespace pet {
namespace {

uint16_t rgb565(float r, float g, float b) {
  const uint8_t ri = static_cast<uint8_t>(r < 0 ? 0 : (r > 255 ? 255 : r));
  const uint8_t gi = static_cast<uint8_t>(g < 0 ? 0 : (g > 255 ? 255 : g));
  const uint8_t bi = static_cast<uint8_t>(b < 0 ? 0 : (b > 255 ? 255 : b));
  return ((ri & 0xF8) << 8) | ((gi & 0xFC) << 3) | (bi >> 3);
}

class St7789DisplayDriver final : public DisplayDriver {
 public:
  St7789DisplayDriver() : tft_(PIN_TFT_CS, PIN_TFT_DC, PIN_TFT_RST) {}

  bool begin() override {
    pinMode(PIN_TFT_BL, OUTPUT);
    digitalWrite(PIN_TFT_BL, HIGH);
    SPI.begin(PIN_TFT_SCLK, -1, PIN_TFT_MOSI, PIN_TFT_CS);
    tft_.init(240, 240);
    tft_.setRotation(0);
    tft_.fillScreen(ST77XX_BLACK);
    return true;
  }

  void render(const PetRenderFrame& frame, bool connected, bool dnd_mode) override {
    // Simple low-flicker vector eye redraw on dark visor background
    const uint16_t bg = rgb565(12, 16, 26);
    const uint16_t eye_color = rgb565(frame.accent_r, frame.accent_g, frame.accent_b);
    const uint16_t blush_color = rgb565(244, 114, 182);

    tft_.fillScreen(bg);

    const int cx = 120 + static_cast<int>(frame.body_offset_x * 28.0f);
    const int cy = 120 + static_cast<int>(frame.body_offset_y * 28.0f);

    draw_eye(cx - 46, cy - 4, frame.left_eye, eye_color);
    draw_eye(cx + 46, cy - 4, frame.right_eye, eye_color);

    if (frame.blush_alpha > 0.25f) {
      tft_.fillCircle(cx - 64, cy + 28, 8, blush_color);
      tft_.fillCircle(cx + 64, cy + 28, 8, blush_color);
    }

    // Subtle top-right connection / DND indicator dot
    tft_.fillCircle(222, 18, 5, connected ? rgb565(52, 211, 153) : rgb565(248, 113, 113));
    if (dnd_mode) {
      tft_.drawCircle(204, 18, 5, rgb565(251, 191, 36));
    }
  }

 private:
  void draw_eye(int x, int y, const EyePose& eye, uint16_t color) {
    const int gx = x + static_cast<int>(eye.offset_x * 12.0f);
    const int gy = y + static_cast<int>(eye.offset_y * 10.0f);
    const int w = static_cast<int>(38.0f * eye.width_scale);
    const int h = std::max(4, static_cast<int>(48.0f * eye.openness));

    switch (eye.style) {
      case EyeStyle::ArcUp:
        tft_.fillRoundRect(gx - w / 2, gy - 8, w, 12, 6, color);
        break;
      case EyeStyle::HalfLid:
        tft_.fillRoundRect(gx - w / 2, gy - h / 2, w, h, 8, color);
        tft_.fillRect(gx - w / 2 - 2, gy - h / 2 - 2, w + 4, h / 2, rgb565(12, 16, 26));
        break;
      case EyeStyle::Spiral:
        tft_.drawCircle(gx, gy, 18, color);
        tft_.drawCircle(gx, gy, 11, color);
        tft_.fillCircle(
            gx + static_cast<int>(std::cos(eye.spiral_angle) * 6.0f),
            gy + static_cast<int>(std::sin(eye.spiral_angle) * 6.0f),
            4,
            color);
        break;
      case EyeStyle::Capsule:
      default:
        tft_.fillRoundRect(gx - w / 2, gy - h / 2, w, h, 14, color);
        break;
    }
  }

  Adafruit_ST7789 tft_;
};

}  // namespace

DisplayDriver* create_display_driver() {
  static St7789DisplayDriver instance;
  return &instance;
}

}  // namespace pet

#endif  // PET_DISPLAY_ST7789
