#pragma once

#include <cmath>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "arena.h"
#include "command_stream.h"
#include "linalg.h"
#include "rig.h"
#include "springs.h"
#include "vrmjs/core.h"

namespace vrmjs {

// Per-vertex input to the skinning kernel (14 words, see skinning.wgsl).
struct SourceVertex {
  float position[3];
  float normal[3];
  uint32_t joints[4];   // absolute palette indices
  uint32_t weights[2];  // 4 x unorm16, summing to 1
  uint32_t morphSlot;   // accumulator slot, or kNoMorph
  uint32_t pad;
};
static_assert(sizeof(SourceVertex) == 56);

struct MorphEntry {
  uint32_t slot;
  float position[3];
  float normal[3];
};
static_assert(sizeof(MorphEntry) == 28);

// Material record as the material shader reads it (see material.wgsl).
struct GpuMaterial {
  float baseColor[4];
  float shadeColor[4];    // rgb, shading shift
  float rimColor[4];      // rgb, rim lighting mix
  float matcapColor[4];   // rgb, rim fresnel power
  float emissive[4];      // rgb, emissive strength
  float outlineColor[4];  // rgb, outline lighting mix
  float shading[4];       // toony, rim lift, normal scale, shading shift texture scale
  float misc[4];          // outline width, alpha cutoff, metallic, roughness
  float uvAnimation[4];   // scroll x, scroll y, rotation, GI equalization
  uint32_t flags[4];      // alpha mode, shading model, outline mode, texture bits | kFlagDoubleSided
  float uv[VRM_TEXTURE_SLOTS * 2][4];
  float user[VRM_MATERIAL_USER_FLOATS];
};
static_assert(sizeof(GpuMaterial) == 512);

struct GpuDraw {
  uint32_t material;
  uint32_t pad[3];
};
static_assert(sizeof(GpuDraw) == 16);

struct GpuActiveTarget {
  uint32_t entryStart;
  uint32_t entryCount;
  uint32_t prefix;
  float weight;
};
static_assert(sizeof(GpuActiveTarget) == 16);

// The material shader with user hook functions spliced in (see material.wgsl).
std::string composeShader(const char* hooks, uint32_t length);

// A GPU buffer whose contents are addressed by an arena's element indices.
struct ArenaBuffer {
  uint32_t id = 0;
  uint32_t elementBytes = 0;
  uint32_t usage = 0;
  bool preserve = true;  // copy old contents when growing
};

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
  void removeTexture(uint32_t handle);
  void removeSampler(uint32_t handle);
  void removeMaterial(uint32_t handle);
  uint32_t createShader(const char* hooks, uint32_t length);
  bool setMaterialShader(uint32_t material, uint32_t shader);
  void setMaterialUser(uint32_t material, const float* values);
  void setMaterialColor(uint32_t material, uint32_t type, const float* rgba);
  void setLight(const float* direction, const float* color);
  void setAmbient(const float* color);

  uint32_t createAvatar(uint32_t nodeCount, const int32_t* parents, const float* trs);
  void destroyAvatar(uint32_t avatar);
  bool setAvatarTransform(uint32_t avatar, const float* matrix16);
  float* nodeTrs(uint32_t avatar);
  uint32_t addSkin(uint32_t avatar, uint32_t jointCount, const uint32_t* jointNodes, const float* inverseBind);
  uint32_t addPrimitive(uint32_t avatar, const vrm_primitive_desc& desc);
  bool setMorphWeight(uint32_t avatar, uint32_t node, uint32_t index, float weight);

  bool setHumanoid(uint32_t avatar, const int32_t* boneNodes);
  float* pose(uint32_t avatar);
  void setHumanoidEnabled(uint32_t avatar, bool enabled);

  uint32_t addExpression(uint32_t avatar, const vrm_expression_desc& desc);
  float* expressionWeights(uint32_t avatar);

  uint32_t addSpringCollider(uint32_t avatar, const vrm_spring_collider_desc& desc);
  uint32_t addSpring(uint32_t avatar, const vrm_spring_desc& desc);
  float* springParams(uint32_t avatar);
  void resetSprings(uint32_t avatar);
  void setSpringsEnabled(uint32_t avatar, bool enabled);

  bool setView(uint32_t avatar, uint32_t view);
  uint32_t addConstraint(uint32_t avatar, const vrm_constraint_desc& desc);
  float* constraintWeights(uint32_t avatar);
  void setConstraintsEnabled(uint32_t avatar, bool enabled);
  bool setLookAt(uint32_t avatar, const vrm_look_at_desc& desc);
  float* lookAtState(uint32_t avatar);
  void setLookAtEnabled(uint32_t avatar, bool enabled);
  uint32_t addClip(const vrm_clip_desc& desc);
  void removeClip(uint32_t clip);
  float clipDuration(uint32_t clip) const;
  uint32_t addAction(uint32_t avatar, uint32_t clip, const uint32_t* expressionMap, uint32_t expressionMapCount);
  void removeAction(uint32_t avatar, uint32_t action);
  float* actions(uint32_t avatar);
  void setSpringForce(float x, float y, float z) { springForce_[0] = x, springForce_[1] = y, springForce_[2] = z; }
  void setSpringMaxStep(float step) { springMaxStep_ = std::isfinite(step) && step > 0 ? step : 0; }
  const float* springTail(uint32_t avatar, uint32_t joint) const { return avatars_[avatar - 1]->springs->tail(joint); }

  void frame(float dt, uint32_t width, uint32_t height);

  const CommandStream& commands() const { return cmds_; }

  // Introspection for tests.
  uint32_t lastDrawCount() const { return static_cast<uint32_t>(drawList_.size()); }
  uint32_t lastOutlineCount() const;
  uint32_t lastActiveTargetCount() const { return static_cast<uint32_t>(activeTargets_.size()); }
  const std::vector<float>& palette() const { return palette_; }
  const math::Mat4& nodeWorld(uint32_t avatar, uint32_t node) const { return avatars_[avatar - 1]->worldMatrices[node]; }
  const GpuMaterial& gpuMaterial(uint32_t handle) const { return gpuMaterials_[handle]; }
  uint32_t vertexHighWater() const { return vertices_.highWater(); }
  float morphWeight(uint32_t avatar, uint32_t node, uint32_t index) const;
  float expressionInput(uint32_t avatar, uint32_t index) const { return avatars_[avatar - 1]->expressionInput[index]; }

 private:
  struct Texture {
    uint32_t gpuId = 0;
  };
  struct Sampler {
    uint32_t gpuId = 0;
  };
  struct Material {
    bool alive = false;
    uint32_t shader = 0;            // custom shader handle, 0 = built-in
    uint32_t pipeline = 0;          // GPU id
    uint32_t outlinePipeline = 0;   // GPU id, 0 when the material has no outline
    uint32_t bindGroup = 0;         // GPU id of the group-1 bind group
    bool blend = false;
    bool doubleSided = false;
    bool depthWrite = true;
    int32_t renderQueueOffset = 0;
    float initialColors[6][4] = {};             // per VRM_COLOR_BIND_*
    float initialUv[VRM_TEXTURE_SLOTS][6] = {};
  };
  struct Shader {
    uint32_t gpuId = 0;
  };
  struct Skin {
    std::vector<uint32_t> jointNodes;
    std::vector<math::Mat4> inverseBind;
    Range palette;
  };
  struct TargetRange {
    uint32_t entryStart;
    uint32_t entryCount;
  };
  struct Primitive {
    uint32_t node = 0;
    uint32_t skin = 0;      // 1-based, 0 = none
    uint32_t material = 0;  // index into materials_
    Range vertices;
    Range indices;
    Range accum;            // morph accumulator slots (one per vertex), empty if no targets
    Range entries;          // all sparse morph entries of this primitive
    Range palette;          // one matrix for non-skinned primitives
    uint32_t morphGroup = 0xffffffffu;
    std::vector<TargetRange> targets;
    bool morphedLastFrame = false;
    uint8_t layers = kLayerFirst | kLayerThird;
    bool headless = false;  // first person draws `firstPersonIndices` instead
    Range firstPersonIndices;
  };
  static constexpr uint8_t kLayerFirst = 1, kLayerThird = 2;
  struct MorphGroup {
    uint32_t node;
    std::vector<float> base;
    std::vector<float> final;
  };
  struct Humanoid {
    int32_t boneNodes[VRM_HUMAN_BONE_COUNT];
    math::Quat parentWorldRest[VRM_HUMAN_BONE_COUNT];
    math::Quat restLocal[VRM_HUMAN_BONE_COUNT];
    math::Mat4 hipsParentInverseRest;
    float pose[VRM_POSE_FLOATS];
    float posed[VRM_POSE_FLOATS];  // scratch: the pose with animations applied
    float restHipsY = 0;
    bool enabled = true;
  };
  struct Action {
    uint32_t clip = 0;  // 1-based, 0 = free slot
    std::vector<uint32_t> expressionMap;
  };
  struct MorphBind {
    uint32_t group;
    uint32_t index;
    float weight;
  };
  struct ColorBind {
    uint32_t material;
    uint32_t type;
    float value[4];
  };
  struct UvBind {
    uint32_t material;
    float scale[2];
    float offset[2];
  };
  struct Expression {
    uint32_t group;
    bool binary;
    uint32_t overrides[3];  // blink, lookAt, mouth
    std::vector<MorphBind> morphBinds;
    std::vector<ColorBind> colorBinds;
    std::vector<UvBind> uvBinds;
  };
  struct Avatar {
    std::vector<int32_t> parents;
    std::vector<float> trs;          // 10 floats per node
    std::vector<uint32_t> order;     // parents before children
    std::vector<math::Mat4> worldMatrices;
    std::vector<Skin> skins;
    std::vector<Primitive> primitives;
    std::vector<MorphGroup> morphGroups;
    std::unique_ptr<Humanoid> humanoid;
    std::vector<Expression> expressions;
    std::vector<float> expressionWeights;
    std::vector<float> expressionInput;   // scratch: weights after animations and look-at
    std::vector<float> expressionAccum;   // scratch: animation mixing
    std::vector<float> expressionAccumWeight;
    std::vector<float> expressionOutput;  // scratch: weights after binary + overrides
    std::vector<uint32_t> boundMaterials;  // materials driven by expressions
    std::unique_ptr<SpringSystem> springs;
    bool springsEnabled = true;
    std::unique_ptr<ConstraintSystem> constraints;
    bool constraintsEnabled = true;
    std::unique_ptr<LookAt> lookAt;
    float lookInput[2] = {0, 0};  // scratch: yaw and pitch after animations
    std::vector<Action> actionSlots;
    std::vector<float> actionState;  // VRM_ACTION_FLOATS per slot
    uint32_t view = VRM_VIEW_ALL;
    math::Mat4 transform = math::Mat4::identity();
  };
  struct DrawItem {
    const Avatar* avatar;
    const Primitive* primitive;
    bool outline;
    const Range* indices;
  };

  Avatar* avatar(uint32_t handle);
  uint32_t newId() { return nextId_++; }
  CommandStream& out() { return inFrame_ ? cmds_ : setup_; }
  void* stage(uint32_t bytes);
  void releaseStaging();
  void createSharedResources();
  uint32_t pipelineFor(uint32_t shader, bool doubleSided, bool blend, bool depthWrite, bool outline);
  void assignPipelines(Material& material, const GpuMaterial& gpu);
  static float* colorField(GpuMaterial& gpu, uint32_t type);
  bool allocate(RangeAllocator& arena, std::vector<ArenaBuffer*> buffers, uint32_t count, Range& out);
  void growArena(RangeAllocator& arena, std::vector<ArenaBuffer*> buffers, uint32_t capacity);
  bool ensureCapacity(ArenaBuffer& buffer, uint32_t& capacityBytes, uint32_t bytes);
  void releasePrimitive(Primitive& prim);
  void recreateBindGroups();
  RigNodes rigNodes(Avatar& avatar) {
    return {avatar.parents.data(), avatar.trs.data(), &avatar.transform, static_cast<uint32_t>(avatar.parents.size())};
  }
  const float* animate(Avatar& avatar, float dt);
  void applyHumanoid(Avatar& avatar, const float* pose);
  void applyLookAt(Avatar& avatar);
  void updateTransforms(Avatar& avatar);
  void updateSprings(Avatar& avatar, float dt);
  void evaluateExpressions(Avatar& avatar);
  void updatePalette(Avatar& avatar);
  void collectMorphs(Avatar& avatar);
  void buildDrawList();

  CommandStream cmds_;   // the stream handed to the host
  CommandStream setup_;  // creation commands queued between frames
  bool inFrame_ = false;
  std::vector<void*> stagingPending_;   // referenced by setup_
  std::vector<void*> stagingInFlight_;  // referenced by cmds_
  uint32_t nextId_ = 1;

  // Shared GPU resources.
  std::vector<Shader> shaders_;  // [0] is the built-in material shader
  uint32_t skinShader_ = 0;
  uint32_t frameLayout_ = 0;
  uint32_t materialLayout_ = 0;
  uint32_t renderPipelineLayout_ = 0;
  uint32_t computeLayout_ = 0;
  uint32_t computePipelineLayout_ = 0;
  uint32_t morphPipeline_ = 0;
  uint32_t skinPipeline_ = 0;
  uint32_t frameUniform_ = 0;
  uint32_t paramsUniform_ = 0;
  uint32_t frameBindGroup_ = 0;
  uint32_t computeBindGroup_ = 0;
  bool bindGroupsDirty_ = true;
  std::vector<std::pair<uint64_t, uint32_t>> pipelines_;  // (key, GPU id); a handful per world
  uint32_t whiteTexture_ = 0;
  uint32_t defaultSampler_ = 0;

  // Arenas: GPU buffers addressed by allocator ranges.
  RangeAllocator vertices_;
  ArenaBuffer sourceBuffer_{0, sizeof(SourceVertex), 0, true};
  ArenaBuffer skinnedBuffer_{0, 24, 0, false};
  ArenaBuffer uvBuffer_{0, 8, 0, true};
  RangeAllocator indices_;
  ArenaBuffer indexBuffer_{0, 4, 0, true};
  RangeAllocator accum_;
  ArenaBuffer accumBuffer_{0, 24, 0, false};
  RangeAllocator entries_;
  ArenaBuffer entryBuffer_{0, sizeof(MorphEntry), 0, true};
  RangeAllocator paletteSlots_;
  ArenaBuffer paletteBuffer_{0, 64, 0, false};

  // Per-frame buffers, grown by doubling.
  ArenaBuffer drawBuffer_{0, 1, 0, false};
  uint32_t drawCapacity_ = 0;
  ArenaBuffer materialBuffer_{0, 1, 0, false};
  uint32_t materialCapacity_ = 0;
  ArenaBuffer activeBuffer_{0, 1, 0, false};
  uint32_t activeCapacity_ = 0;

  std::vector<Texture> textures_;
  std::vector<uint32_t> freeTextures_;
  std::vector<Sampler> samplers_;
  std::vector<uint32_t> freeSamplers_;
  std::vector<Material> materials_;  // [0] is the default material
  std::vector<uint32_t> freeMaterials_;
  std::vector<GpuMaterial> gpuMaterials_;
  bool materialsDirty_ = true;
  std::vector<Clip> clips_;
  std::vector<std::unique_ptr<Avatar>> avatars_;  // null when destroyed
  std::vector<uint32_t> freeAvatars_;

  // Per-frame data, kept across frames to avoid reallocation.
  std::vector<float> palette_;  // 16 floats per matrix, mirrors paletteBuffer_
  std::vector<DrawItem> drawList_;
  std::vector<GpuDraw> gpuDraws_;
  std::vector<GpuActiveTarget> activeTargets_;
  std::vector<Range> accumToClear_;
  uint32_t entryTotal_ = 0;
  struct FrameUniform {
    float viewProj[16];
    float view[16];
    float cameraPosition[4];  // xyz, time
    float lightDirection[4];  // towards the light, projection[1][1]
    float lightColor[4];
    float ambient[4];
  };
  alignas(16) FrameUniform frameUniformData_ = {};
  alignas(16) uint32_t params_[4] = {};

  float camera_[9] = {0.0f, 1.0f, 3.0f, 0.0f, 1.0f, 0.0f, 0.5236f, 0.1f, 100.0f};
  float clear_[4] = {0.07f, 0.08f, 0.11f, 1.0f};
  float springForce_[3] = {0, 0, 0};
  float springMaxStep_ = 0;
  float lightDirection_[3] = {-0.57735027f, -0.57735027f, -0.57735027f};  // travel direction
  float lightColor_[3] = {3.14159265f, 3.14159265f, 3.14159265f};
  float ambient_[3] = {0, 0, 0};
  float time_ = 0.0f;
};

}  // namespace vrmjs
