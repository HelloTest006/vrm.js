#pragma once

#include <cstdint>
#include <vector>

#include "command_stream.h"
#include "linalg.h"
#include "vrmjs/core.h"

namespace vrmjs {

// Interleaved vertex layout shared by every mesh (48 bytes).
struct Vertex {
  float position[3];
  float normal[3];
  float uv[2];
  uint16_t joints[4];
  uint16_t weights[4];  // unorm16, normalized to sum to 1
};
static_assert(sizeof(Vertex) == 48);

// Material record as the shader reads it (64 bytes, std430-compatible).
struct GpuMaterial {
  float baseColor[4];
  float uvRow0[4];
  float uvRow1[4];
  float alphaCutoff;
  uint32_t alphaMode;
  uint32_t pad[2];
};
static_assert(sizeof(GpuMaterial) == 64);

struct GpuDraw {
  uint32_t jointOffset;
  uint32_t material;
  uint32_t pad[2];
};
static_assert(sizeof(GpuDraw) == 16);

// The simulation and render frontend. Load-time calls queue resource
// creation commands; frame() prepends them to that frame's command stream.
class World {
 public:
  World();
  ~World();
  World(const World&) = delete;
  World& operator=(const World&) = delete;

  void setCamera(const float* params9);
  void setClearColor(float r, float g, float b, float a);

  uint32_t addTexture(uint32_t imageSlot, const void* data, uint32_t width, uint32_t height, uint32_t format,
                      uint32_t flags);
  uint32_t addSampler(uint32_t mag, uint32_t min, uint32_t mip, uint32_t addressU, uint32_t addressV);
  uint32_t addMaterial(const vrm_material_desc& desc);

  uint32_t createAvatar(uint32_t nodeCount, const int32_t* parents, const float* trs);
  bool setAvatarTransform(uint32_t avatar, const float* matrix16);
  uint32_t addSkin(uint32_t avatar, uint32_t jointCount, const uint32_t* jointNodes, const float* inverseBind);
  uint32_t addPrimitive(uint32_t avatar, const vrm_primitive_desc& desc);

  void frame(float dt, uint32_t width, uint32_t height);

  const CommandStream& commands() const { return cmds_; }

  // Introspection for tests.
  uint32_t lastDrawCount() const { return static_cast<uint32_t>(drawList_.size()); }
  const std::vector<float>& lastJointData() const { return jointData_; }

 private:
  struct Texture {
    uint32_t gpuId;
  };
  struct Sampler {
    uint32_t gpuId;
  };
  struct Material {
    uint32_t pipeline;   // GPU id
    uint32_t bindGroup;  // GPU id of the group-1 bind group
    bool blend;
    int32_t renderQueueOffset;
  };
  struct Skin {
    std::vector<uint32_t> jointNodes;
    std::vector<math::Mat4> inverseBind;
  };
  struct Avatar {
    std::vector<int32_t> parents;
    std::vector<float> trs;          // 10 floats per node
    std::vector<uint32_t> order;     // parents before children
    std::vector<math::Mat4> worldMatrices;
    std::vector<Skin> skins;
    std::vector<uint32_t> primitives;  // indices into World::primitives_
    math::Mat4 transform = math::Mat4::identity();
  };
  struct Primitive {
    uint32_t avatar;     // index into avatars_
    uint32_t node;
    uint32_t skin;       // 1-based, 0 = none
    uint32_t material;   // index into materials_
    uint32_t vertexBuffer;
    uint32_t indexBuffer;  // 0 = non-indexed
    uint32_t count;        // index count, or vertex count when non-indexed
    uint32_t indexFormat;
  };
  struct DrawItem {
    uint32_t primitive;
    uint32_t jointOffset;
  };
  struct GrowableBuffer {
    uint32_t id = 0;
    uint32_t capacity = 0;  // bytes
  };

  uint32_t newId() { return nextId_++; }
  void* stage(uint32_t bytes);
  void releaseStaging();
  void createSharedResources();
  uint32_t pipelineFor(bool doubleSided, bool blend, bool depthWrite);
  bool ensureCapacity(GrowableBuffer& buffer, uint32_t bytes);
  void createFrameBindGroup();
  void updateTransforms();
  void buildDrawList();

  CommandStream cmds_;   // the stream handed to the host
  CommandStream setup_;  // creation commands queued between frames
  std::vector<void*> stagingPending_;   // referenced by setup_
  std::vector<void*> stagingInFlight_;  // referenced by cmds_
  uint32_t nextId_ = 1;

  // Shared GPU resources.
  uint32_t shader_ = 0;
  uint32_t frameLayout_ = 0;
  uint32_t materialLayout_ = 0;
  uint32_t pipelineLayout_ = 0;
  uint32_t frameUniform_ = 0;
  uint32_t frameBindGroup_ = 0;
  uint32_t pipelines_[8] = {};
  GrowableBuffer jointBuffer_;
  GrowableBuffer drawBuffer_;
  GrowableBuffer materialBuffer_;
  uint32_t whiteTexture_ = 0;
  uint32_t defaultSampler_ = 0;

  std::vector<Texture> textures_;
  std::vector<Sampler> samplers_;
  std::vector<Material> materials_;  // [0] is the default material
  std::vector<GpuMaterial> gpuMaterials_;
  bool materialsDirty_ = true;
  std::vector<Avatar> avatars_;
  std::vector<Primitive> primitives_;

  // Per-frame data, kept across frames to avoid reallocation.
  std::vector<float> jointData_;  // 16 floats per joint matrix
  std::vector<DrawItem> drawList_;
  std::vector<GpuDraw> gpuDraws_;
  alignas(16) float viewProj_[16] = {};

  float camera_[9] = {0.0f, 1.0f, 3.0f, 0.0f, 1.0f, 0.0f, 0.5236f, 0.1f, 100.0f};
  float clear_[4] = {0.07f, 0.08f, 0.11f, 1.0f};
  float time_ = 0.0f;
};

}  // namespace vrmjs
