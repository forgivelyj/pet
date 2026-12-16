#pragma once

#include <cstddef>
#include <cstdint>
#include <vector>

namespace pet {

// Bounded circular byte buffer for 16kHz / 16-bit / Mono PCM downlink jitter buffering.
// Supports instant O(1) flush() for <10ms Barge-in mute.
class AudioRingBuffer {
 public:
  explicit AudioRingBuffer(size_t capacity_bytes = 32768);

  // Writes up to `len` bytes; drops overflow tail cleanly if full. Returns bytes written.
  size_t write(const uint8_t* data, size_t len);

  // Reads up to `len` bytes into `out`. Returns bytes read.
  size_t read(uint8_t* out, size_t len);

  // Instantly discards all buffered audio (called on barge-in / abort / new turn).
  void flush();

  size_t available() const { return size_; }
  size_t free_space() const { return buffer_.size() - size_; }
  size_t capacity() const { return buffer_.size(); }
  bool empty() const { return size_ == 0; }

 private:
  std::vector<uint8_t> buffer_;
  size_t read_pos_ = 0;
  size_t write_pos_ = 0;
  size_t size_ = 0;
};

// Computes RMS amplitude of 16-bit signed little-endian PCM samples (for local VAD).
float compute_pcm16_rms(const uint8_t* pcm_bytes, size_t byte_len);

}  // namespace pet
