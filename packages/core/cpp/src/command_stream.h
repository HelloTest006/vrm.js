#pragma once

#include <cstdint>
#include <cstdlib>
#include <cstring>

namespace vrmjs {

// Growable stream of 32-bit command words. Capacity is kept across frames, so
// a steady-state frame performs no allocation.
class CommandStream {
 public:
  CommandStream() = default;
  CommandStream(const CommandStream&) = delete;
  CommandStream& operator=(const CommandStream&) = delete;
  ~CommandStream() { std::free(data_); }

  void clear() { len_ = 0; }
  const uint32_t* data() const { return data_; }
  uint32_t size() const { return len_; }

  // Starts a command and returns a pointer to its payload words.
  uint32_t* begin(uint32_t op, uint32_t payloadWords) {
    const uint32_t total = payloadWords + 1;
    reserve(len_ + total);
    uint32_t* p = data_ + len_;
    *p = op | (total << 16);
    len_ += total;
    return p + 1;
  }

  template <typename... Words>
  void emit(uint32_t op, Words... words) {
    [[maybe_unused]] uint32_t* p = begin(op, sizeof...(Words));
    ((*p++ = static_cast<uint32_t>(words)), ...);
  }

  void append(const CommandStream& other) {
    if (other.len_ == 0) return;
    reserve(len_ + other.len_);
    std::memcpy(data_ + len_, other.data_, other.len_ * sizeof(uint32_t));
    len_ += other.len_;
  }

  static uint32_t f32(float value) {
    uint32_t bits;
    std::memcpy(&bits, &value, sizeof bits);
    return bits;
  }

  // Byte offset of `p` in linear memory. Only meaningful on wasm32; native
  // builds (tests) never dereference it.
  static uint32_t ptr(const void* p) {
    return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(p));
  }

 private:
  void reserve(uint32_t words) {
    if (words <= cap_) return;
    uint32_t cap = cap_ ? cap_ * 2 : 256;
    while (cap < words) cap *= 2;
    data_ = static_cast<uint32_t*>(std::realloc(data_, cap * sizeof(uint32_t)));
    if (!data_) std::abort();
    cap_ = cap;
  }

  uint32_t* data_ = nullptr;
  uint32_t len_ = 0;
  uint32_t cap_ = 0;
};

}  // namespace vrmjs
