#pragma once

// ============================================================================
// AI Desktop Pet — ESP32-S3 Hardware & Network Configuration
// ============================================================================
// Copy or override these values via PlatformIO build_flags or edit locally
// (do NOT commit personal Wi-Fi passwords).

#ifndef PET_WIFI_SSID
#define PET_WIFI_SSID "YOUR_WIFI_SSID"
#endif

#ifndef PET_WIFI_PASSWORD
#define PET_WIFI_PASSWORD "YOUR_WIFI_PASSWORD"
#endif

// LAN IP of the computer running `pet-core` (`uv run uvicorn app.main:app --host 0.0.0.0 --port 8765`)
#ifndef PET_CORE_HOST
#define PET_CORE_HOST "192.168.1.100"
#endif

#ifndef PET_CORE_PORT
#define PET_CORE_PORT 8765
#endif

#ifndef PET_CORE_WS_PATH
#define PET_CORE_WS_PATH "/ws/pet"
#endif

#ifndef PET_DEVICE_ID
#define PET_DEVICE_ID "esp32_desk_01"
#endif

// Capability flags reported in `hello` handshake
#ifndef PET_HAS_SCREEN
#define PET_HAS_SCREEN true
#endif

#ifndef PET_SERVO_DOF
#define PET_SERVO_DOF 2
#endif

// ----------------------------------------------------------------------------
// GPIO Pinout (ESP32-S3-DevKitC-1 N16R8 — zero strapping-pin conflicts)
// ----------------------------------------------------------------------------

// Capacitive touch sensor (TTP223 OUT -> GPIO4, active HIGH)
#define PIN_TOUCH_HEAD 4

// Optional physical Push-To-Talk (PTT) button (active LOW with INPUT_PULLUP)
#define PIN_PTT_BUTTON 0  // Built-in BOOT button on most ESP32-S3 boards

// 2-DOF Metal-Gear Servos (MG90S — power servos from external 5V rail, common GND!)
#define PIN_SERVO_PITCH 17  // Head nod (up/down)
#define PIN_SERVO_YAW   18  // Head turn (left/right)

// I2S Microphone (INMP441 — 16kHz / 16-bit / Mono)
#define PIN_I2S_MIC_SCK 5   // BCLK / SCK
#define PIN_I2S_MIC_WS  6   // LRCLK / WS
#define PIN_I2S_MIC_SD  7   // DOUT / SD

// I2S Amplifier (MAX98357A — 16kHz / 16-bit / Mono)
#define PIN_I2S_SPK_BCLK 15
#define PIN_I2S_SPK_LRC  16
#define PIN_I2S_SPK_DIN  8

// Display Option A: I2C OLED (SSD1306 / SH1106, 128x64)
#define PIN_OLED_SDA 41
#define PIN_OLED_SCL 42

// Display Option B: SPI IPS Color LCD (ST7789, 240x240)
#define PIN_TFT_MOSI 11
#define PIN_TFT_SCLK 12
#define PIN_TFT_CS   10
#define PIN_TFT_DC   13
#define PIN_TFT_RST  14
#define PIN_TFT_BL   21

// ----------------------------------------------------------------------------
// Audio & Protocol Constants (aligned 1:1 with docs/design/protocol.md)
// ----------------------------------------------------------------------------
#define PET_AUDIO_SAMPLE_RATE     16000
#define PET_AUDIO_CHANNELS        1
#define PET_AUDIO_FRAME_MS        20
#define PET_AUDIO_20MS_BYTES      640    // 16000 * 2 * 0.020
#define PET_AUDIO_RING_BYTES      32768  // 32 KB (~1.02s 16kHz PCM jitter buffer)
#define PET_HEARTBEAT_INTERVAL_MS 15000
#define PET_VAD_BARGE_IN_RMS      900    // Local RMS threshold for voice barge-in
