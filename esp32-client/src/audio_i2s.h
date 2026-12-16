#pragma once

#include <Arduino.h>
#include <driver/i2s.h>

#include "audio_ring_buffer.h"
#include "pet_config.h"

namespace pet {

// Dual-port I2S audio driver:
// - I2S_NUM_0: INMP441 microphone (16kHz / 16-bit / Mono, 640B = 20ms frames)
// - I2S_NUM_1: MAX98357A speaker amp fed from a 32KB AudioRingBuffer
class AudioI2sEngine {
 public:
  AudioI2sEngine() : playback_ring_(PET_AUDIO_RING_BYTES) {}

  bool begin() {
    // 1. Configure INMP441 Microphone on I2S_NUM_0
    i2s_config_t mic_cfg = {};
    mic_cfg.mode = static_cast<i2s_mode_t>(I2S_MODE_MASTER | I2S_MODE_RX);
    mic_cfg.sample_rate = PET_AUDIO_SAMPLE_RATE;
    mic_cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
    mic_cfg.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
    mic_cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
    mic_cfg.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
    mic_cfg.dma_buf_count = 6;
    mic_cfg.dma_buf_len = 320;  // 20ms @ 16kHz
    mic_cfg.use_apll = false;

    i2s_pin_config_t mic_pins = {};
    mic_pins.bck_io_num = PIN_I2S_MIC_SCK;
    mic_pins.ws_io_num = PIN_I2S_MIC_WS;
    mic_pins.data_out_num = I2S_PIN_NO_CHANGE;
    mic_pins.data_in_num = PIN_I2S_MIC_SD;

    if (i2s_driver_install(I2S_NUM_0, &mic_cfg, 0, nullptr) != ESP_OK) {
      return false;
    }
    i2s_set_pin(I2S_NUM_0, &mic_pins);

    // 2. Configure MAX98357A Speaker on I2S_NUM_1
    i2s_config_t spk_cfg = {};
    spk_cfg.mode = static_cast<i2s_mode_t>(I2S_MODE_MASTER | I2S_MODE_TX);
    spk_cfg.sample_rate = PET_AUDIO_SAMPLE_RATE;
    spk_cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
    spk_cfg.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
    spk_cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
    spk_cfg.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
    spk_cfg.dma_buf_count = 8;
    spk_cfg.dma_buf_len = 320;
    spk_cfg.use_apll = false;
    spk_cfg.tx_desc_auto_clear = true;

    i2s_pin_config_t spk_pins = {};
    spk_pins.bck_io_num = PIN_I2S_SPK_BCLK;
    spk_pins.ws_io_num = PIN_I2S_SPK_LRC;
    spk_pins.data_out_num = PIN_I2S_SPK_DIN;
    spk_pins.data_in_num = I2S_PIN_NO_CHANGE;

    if (i2s_driver_install(I2S_NUM_1, &spk_cfg, 0, nullptr) != ESP_OK) {
      return false;
    }
    i2s_set_pin(I2S_NUM_1, &spk_pins);
    initialized_ = true;
    return true;
  }

  size_t enqueue_playback(const uint8_t* pcm_data, size_t len) {
    return playback_ring_.write(pcm_data, len);
  }

  // Instant <10ms Barge-in mute: clears ring buffer and zeroes I2S TX DMA
  void flush_playback() {
    playback_ring_.flush();
    if (initialized_) {
      i2s_zero_dma_buffer(I2S_NUM_1);
    }
  }

  // Drain one 20ms frame (640B) from ring buffer to MAX98357A
  void pump_playback() {
    if (!initialized_ || playback_ring_.available() < PET_AUDIO_20MS_BYTES) {
      return;
    }
    uint8_t frame[PET_AUDIO_20MS_BYTES];
    const size_t n = playback_ring_.read(frame, sizeof(frame));
    if (n > 0) {
      size_t written = 0;
      i2s_write(I2S_NUM_1, frame, n, &written, 0);
    }
  }

  // Read one 20ms mic frame (640B) non-blocking; returns bytes read
  size_t read_mic_frame(uint8_t* out_640b) {
    if (!initialized_) {
      return 0;
    }
    size_t bytes_read = 0;
    i2s_read(I2S_NUM_0, out_640b, PET_AUDIO_20MS_BYTES, &bytes_read, 0);
    return bytes_read;
  }

  bool is_playing() const { return !playback_ring_.empty(); }

 private:
  AudioRingBuffer playback_ring_;
  bool initialized_ = false;
};

}  // namespace pet
