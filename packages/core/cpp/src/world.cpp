#include "world.h"

#include <cmath>

#include "generated/protocol.h"
#include "generated/shaders.h"

namespace vrmjs {

using namespace protocol;

namespace {

// x, y, r, g, b
constexpr uint32_t kVertexStride = 5 * sizeof(float);
const float kTriangle[] = {
    0.0f,   0.7f,   1.0f, 0.35f, 0.35f,
    -0.61f, -0.35f, 0.35f, 1.0f, 0.45f,
    0.61f,  -0.35f, 0.35f, 0.5f, 1.0f,
};

}  // namespace

void World::createResources() {
  vertexBuffer_ = newId();
  cmds_.emit(Op::CreateBuffer, vertexBuffer_, BufferUsage::Vertex, sizeof kTriangle,
             CommandStream::ptr(kTriangle));

  uniformBuffer_ = newId();
  cmds_.emit(Op::CreateBuffer, uniformBuffer_, BufferUsage::Uniform, sizeof frameUniform_, 0);

  shader_ = newId();
  cmds_.emit(Op::CreateShader, shader_, CommandStream::ptr(shaders::triangle_wgsl),
             sizeof shaders::triangle_wgsl - 1);

  pipeline_ = newId();
  cmds_.emit(Op::CreatePipeline, pipeline_, shader_, Topology::TriangleList, CullMode::None,
             /*flags*/ 0, kVertexStride, /*attrCount*/ 2,
             /*location*/ 0, VertexFormat::Float32x2, /*offset*/ 0,
             /*location*/ 1, VertexFormat::Float32x3, /*offset*/ 2 * sizeof(float));

  bindGroup_ = newId();
  cmds_.emit(Op::CreateBindGroup, bindGroup_, pipeline_, /*groupIndex*/ 0, /*entryCount*/ 1,
             /*binding*/ 0, uniformBuffer_, /*offset*/ 0, sizeof frameUniform_);
}

void World::frame(float dt, uint32_t width, uint32_t height) {
  cmds_.clear();
  time_ += dt;

  if (!initialized_) {
    createResources();
    initialized_ = true;
  }

  // Rotate about Z, then scale so the triangle keeps its shape at any aspect.
  const float aspect = height > 0 ? static_cast<float>(width) / static_cast<float>(height) : 1.0f;
  const float sx = aspect > 1.0f ? 1.0f / aspect : 1.0f;
  const float sy = aspect > 1.0f ? 1.0f : aspect;
  const float angle = time_ * 0.8f;
  const float c = std::cos(angle);
  const float s = std::sin(angle);
  float* m = frameUniform_;  // column-major
  m[0] = c * sx;
  m[1] = s * sy;
  m[4] = -s * sx;
  m[5] = c * sy;
  m[10] = 1.0f;
  m[15] = 1.0f;

  cmds_.emit(Op::WriteBuffer, uniformBuffer_, 0, CommandStream::ptr(frameUniform_),
             sizeof frameUniform_);

  cmds_.emit(Op::BeginPass, Target::Surface, PassFlags::ClearColor | PassFlags::ClearDepth,
             CommandStream::f32(0.07f), CommandStream::f32(0.08f), CommandStream::f32(0.11f),
             CommandStream::f32(1.0f), CommandStream::f32(1.0f));
  cmds_.emit(Op::SetPipeline, pipeline_);
  cmds_.emit(Op::SetBindGroup, 0, bindGroup_);
  cmds_.emit(Op::SetVertexBuffer, 0, vertexBuffer_, 0);
  cmds_.emit(Op::Draw, 3, 1, 0, 0);
  cmds_.emit(Op::EndPass);
}

}  // namespace vrmjs
