#pragma once

#include <cstdint>

#include "command_stream.h"

namespace vrmjs {

// The render frontend. In M0 it owns a single hard-coded triangle so the
// whole path (core -> command stream -> GPU backend) can be proven end to
// end; M1 replaces the triangle with real scene data.
class World {
 public:
  void frame(float dt, uint32_t width, uint32_t height);

  const CommandStream& commands() const { return cmds_; }

 private:
  void createResources();
  uint32_t newId() { return nextId_++; }

  CommandStream cmds_;
  uint32_t nextId_ = 1;
  bool initialized_ = false;
  float time_ = 0.0f;

  uint32_t vertexBuffer_ = 0;
  uint32_t uniformBuffer_ = 0;
  uint32_t shader_ = 0;
  uint32_t pipeline_ = 0;
  uint32_t bindGroup_ = 0;

  // Per-frame uniform data, uploaded straight from core memory.
  alignas(16) float frameUniform_[16] = {};
};

}  // namespace vrmjs
