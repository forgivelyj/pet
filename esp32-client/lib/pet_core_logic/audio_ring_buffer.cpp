#include "audio_ring_buffer.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace pet {

AudioRingBuffer::AudioRingBuffer(size_t capacity_bytes)
    : buffer_(std::max<size_t>(640, capacity_bytes)) {}

size_t AudioRingBuffer::write(const uint8_t* data, size_t len) {
  if (!data || len == 0) {
    return 0;
  }
  const size_t to_write = std::min(len, free_space());
  if (to_write == 0) {
    return 0;
  }
  const size_t cap = buffer_.size();
  const size_t first = std::min(to_write, cap - write_pos_);
  std::memcpy(buffer_.data() + write_pos_, data, first);
  if (to_write > first) {
    std::memcpy(buffer_.data(), data + first, to_write - first);
  }
  write_pos_ = (write_pos_ + to_write) % cap;
  size_ += to_write;
  return to_write;
}

size_t AudioRingBuffer::read(uint8_t* out, size_t len) {
  if (!out || len == 0 || size_ == 0) {
    return 0;
  }
  const size_t to_read = std::min(len, size_);
  const size_t cap = buffer_.size();
  const size_t first = std::min(to_read, cap - read_pos_);
  std::memcpy(out, buffer_.data() + read_pos_, first);
  if (to_read > first) {
    std::memcpy(out + first, buffer_.data(), to_read - first);
  }
  read_pos_ = (read_pos_ + to_read) % cap;
  size_ -= to_read;
  return to_read;
}

void AudioRingBuffer::flush() {
  read_pos_ = 0;
  write_pos_ = 0;
  size_ = 0;
}

float compute_pcm16_rms(const uint8_t* pcm_bytes, size_t byte_len) {
  const size_t samples = byte_len / 2;
  if (!pcm_bytes || samples == 0) {
    return 0.0f;
  }
  double sum_sq = 0.0;
  for (size_t i = 0; i < samples; ++i) {
    const int16_t sample = static_cast<int16_t>(
        static_cast<uint16_t>(pcm_bytes[i * 2]) |
        (static_cast<uint16_t>(pcm_bytes[i * 2 + 1]) << 8));
    const double s = static_cast<double>(sample);
    sum_sq += s * s;
  }
  return static_cast<float>(std::sqrt(sum_sq / static_cast<double>(samples)));
}

}  // namespace pet
