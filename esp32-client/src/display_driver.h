#pragma once

#include "pet_animation.h"

namespace pet {

// Hardware-agnostic display interface for ESP32-S3 small screens.
// Concrete implementations are selected at compile time via platformio.ini:
//   -DPET_DISPLAY_ST7789  -> 240x240 SPI IPS color LCD
//   -DPET_DISPLAY_OLED    -> 128x64 I2C OLED (SSD1306/SH1106)
class DisplayDriver {
 public:
  virtual ~DisplayDriver() = default;
  virtual bool begin() = 0;
  virtual void render(const PetRenderFrame& frame, bool connected, bool dnd_mode) = 0;
};

// Factory returning the active compile-time display implementation (or a safe no-op).
DisplayDriver* create_display_driver();

}  // namespace pet
