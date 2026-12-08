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

// Per-vertex input to the skinning kernel: three 16-byte rows, each one
// vector load on the GPU (see skinning.wgsl). Shared by every instance of a
// mesh, so nothing in it is per avatar.
struct SourceVertex {
  float position[3];
  float u;
  float normal[3];
  float v;
  uint32_t joints[2];   // 4 x u16 skin-local joint indices
  uint32_t weights[2];  // 4 x unorm16, summing to 1
};
static_assert(sizeof(SourceVertex) == 48);

struct MorphEntry {
  uint32_t vertex;  // within the primitive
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
  float specular[4];      // specular colour rgb, specular factor
  float coat[4];          // index of refraction, clearcoat, clearcoat roughness, 0
  uint32_t flags[4];      // alpha mode, shading model, outline mode, texture bits | kFlagDoubleSided
  float uv[VRM_TEXTURE_SLOTS * 2][4];
  float user[VRM_MATERIAL_USER_FLOATS];
  uint32_t layers[12];  // per texture slot: its layer in the bound texture array
};
static_assert(sizeof(GpuMaterial) == 592);

struct GpuDraw {
  uint32_t material;
  uint32_t receiveShadow;
  uint32_t vertexBase;  // the instance's first output vertex
  uint32_t extras;      // 1 when its vertices have a second UV set or colours (see ExtraVertex)
};

// What the skinning kernel does not touch: the second UV set and the vertex
// colour, in a buffer indexed like the skinned vertices and written when an
// avatar is laid out. Only avatars that have either read it.
struct ExtraVertex {
  float uv1[2];       // uv1[0] >= kNoUv1: none, use the first set
  uint32_t color[2];  // RGBA, 4 x unorm16
};
static_assert(sizeof(ExtraVertex) == 16);

// A spatially compact run of a static mesh's triangles, culled on its own.
struct MeshCell {
  uint32_t first, count;  // indices, within the mesh's index list
  float center[3];        // bounding sphere in mesh space
  float radius;
};
static_assert(sizeof(GpuDraw) == 16);

struct GpuActiveTarget {
  uint32_t entryStart;
  uint32_t entryCount;
  uint32_t prefix;
  float weight;
  uint32_t accumBase;
};
static_assert(sizeof(GpuActiveTarget) == 20);

// One skin-kernel workgroup: up to 64 vertices of one primitive instance.
struct GpuChunk {
  uint32_t source;
  uint32_t output;
  uint32_t count;
  uint32_t paletteBase;
  uint32_t accumBase;  // kNoMorph when the instance has no accumulator
  uint32_t material;   // written into every output vertex (merged draws mix materials)
  uint32_t morphSlot;  // the instance's "morphed this frame" flag (when accumBase is set)
};
static_assert(sizeof(GpuChunk) == 28);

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
  explicit World(uint32_t flags = 0);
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
  bool setLights(uint32_t count, const vrm_light_desc* lights);
  void setHemisphere(const float* sky, const float* ground);
  void setExposure(float exposure) { exposure_ = exposure; }
  void setFog(uint32_t mode, const float* color, float near, float far, float density);
  void setToneMapping(uint32_t mode) { toneMapping_ = mode <= VRM_TONE_MAPPING_NEUTRAL ? mode : 0; }
  uint32_t lastCulledCells() const { return culledCells_; }
  bool setEnvironment(const vrm_environment_desc& desc);
  bool setBackdrop(uint32_t texture, uint32_t fit);
  bool linkSprings(uint32_t avatar, uint32_t a, uint32_t b, float stiffness);
  void clearSpringLinks(uint32_t avatar);
  void setEnvironmentSH(const float* sh27);
  bool setPost(const vrm_post_desc& desc);
  bool attachAvatar(uint32_t handle, uint32_t parent, uint32_t node, const float* matrix16);
  void detachAvatar(uint32_t handle);
  void setSpringTurbulence(float strength, float frequency, float scale) {
    springWind_.turbulence = strength, springWind_.frequency = frequency, springWind_.scale = scale;
  }
  void setSpringFlags(uint32_t handle, uint32_t flags);
  bool setShadow(const vrm_shadow_desc& desc);
  const float* shadowMatrix() const { return shadowActive_ ? frameUniformData_.lightViewProj : nullptr; }
  void setAvatarShadow(uint32_t avatar, bool cast, bool receive);
  void setAvatarStatic(uint32_t avatar, bool isStatic);
  void invalidateAvatar(uint32_t avatar);
  void setAvatarVisible(uint32_t avatar, bool visible);
  // Chunks skinned and whole avatars culled in the last frame.
  uint32_t lastSkinnedChunks() const { return lastSkinnedChunks_; }
  uint32_t lastCulledAvatars() const { return culledAvatars_; }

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
  float* motionOverlay(uint32_t avatar);
  float* nodeMotion(uint32_t avatar, uint32_t count);
  const float* nodeWorlds(uint32_t avatar);
  bool bounds(uint32_t avatar, float* out6);
  float* ik(uint32_t avatar);
  const float* finalPose(uint32_t avatar);
  const float* finalExpressions(uint32_t avatar);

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
  void setSpringWind(float x, float y, float z) {
    springWind_.wind[0] = x, springWind_.wind[1] = y, springWind_.wind[2] = z;
  }
  void setSpringForce(float x, float y, float z) {
    springWind_.force[0] = x, springWind_.force[1] = y, springWind_.force[2] = z;
  }
  void setSpringMaxStep(float step) { springMaxStep_ = std::isfinite(step) && step > 0 ? step : 0; }
  bool setSpringLod(const vrm_spring_lod_desc& desc);
  // Primitive merging (on by default): an avatar's opaque primitives that
  // share pipelines and bind group draw as one indexed draw.
  void setMerging(bool enabled);
  // GPU profiling: palette, morph and skin dispatches in separate compute
  // passes, so per-pass timestamps time each one.
  void setProfiling(bool enabled) { profiling_ = enabled; }
  void setAvatarSpringLod(uint32_t avatar, int32_t level);
  uint32_t avatarSpringLod(uint32_t avatar) const;
  // Tests: the joint data uploaded last frame (12 floats per palette slot),
  // and a primitive's CPU morph sums and flag (worlds without compute).
  const float* jointPalette() const { return jointWorlds_.data(); }
  const float* morphSums(uint32_t avatar, uint32_t primitive) const {
    const Primitive& p = avatars_[avatar - 1]->primitives[primitive];
    return accumData_.empty() ? nullptr : &accumData_[size_t(p.accum.start) * 6];
  }
  uint32_t morphFlag(uint32_t avatar, uint32_t primitive) const {
    return morphFlags_[avatars_[avatar - 1]->primitives[primitive].morphSlot];
  }
  const float* springTail(uint32_t avatar, uint32_t joint) const { return avatars_[avatar - 1]->springs->tail(joint); }

  void frame(float dt, uint32_t width, uint32_t height);
  void flush();

  const CommandStream& commands() const { return cmds_; }

  // Introspection for tests.
  uint32_t lastDrawCount() const { return static_cast<uint32_t>(drawList_.size()); }
  uint32_t lastDrawCallCount() const { return drawCalls_; }
  uint32_t textureArrayCount() const;
  uint32_t textureLayer(uint32_t handle) const { return textures_[handle - 1].layer; }
  uint32_t lastOutlineCount() const;
  uint32_t lastActiveTargetCount() const { return static_cast<uint32_t>(activeTargets_.size()); }
  // Per palette slot, the joint's (or unskinned node's) world matrix as four
  // packed columns of 3 floats; the GPU multiplies in the inverse bind.
  const std::vector<float>& jointWorlds() const { return jointWorlds_; }
  const math::Mat4& nodeWorld(uint32_t avatar, uint32_t node) const { return avatars_[avatar - 1]->worldMatrices[node]; }
  const GpuMaterial& gpuMaterial(uint32_t handle) const { return gpuMaterials_[handle]; }
  uint32_t vertexHighWater() const { return outputVertices_.highWater(); }
  uint32_t sourceVertexHighWater() const { return sourceVertices_.highWater(); }
  uint32_t meshCount() const;
  uint32_t mergedIndexListCount() const { return static_cast<uint32_t>(merged_.size()); }
  float morphWeight(uint32_t avatar, uint32_t node, uint32_t index) const;
  float expressionInput(uint32_t avatar, uint32_t index) const { return avatars_[avatar - 1]->expressionInput[index]; }

 private:
  // Textures live as layers of 2D texture arrays (see packTextures): equal
  // size, format and mip count share an array, so materials share bind groups.
  struct Texture {
    bool alive = false;
    uint32_t gpuId = 0;  // the standalone texture until packed, then 0
    uint32_t width = 0, height = 0, format = 0, mips = 1;
    uint32_t array = 0;  // 1-based index into textureArrays_, 0 while pending
    bool standalone = false;  // the environment map: never packed into an array
    uint32_t layer = 0;
  };
  struct TextureArray {
    uint32_t gpuId = 0;  // 0: destroyed (every layer freed)
    uint32_t width = 0, height = 0, format = 0, mips = 1;
    std::vector<uint8_t> used;  // per layer
    uint32_t usedCount = 0;
  };
  struct Sampler {
    uint32_t gpuId = 0;  // shared by samplers with the same parameters
  };
  // GPU objects shared by equal descriptions, refcounted.
  struct SharedSampler {
    uint32_t key = 0;
    uint32_t gpuId = 0;
    uint32_t refs = 0;
  };
  struct SharedBindGroup {
    uint32_t key[VRM_TEXTURE_SLOTS * 2] = {};  // texture then sampler GPU ids
    uint32_t gpuId = 0;
    uint32_t refs = 0;
  };
  struct Material {
    bool alive = false;
    uint32_t shader = 0;            // custom shader handle, 0 = built-in
    uint32_t pipeline = 0;          // GPU id
    uint32_t outlinePipeline = 0;   // GPU id, 0 when the material has no outline
    uint32_t shadowPipeline = 0;    // GPU id of the depth-only caster pipeline
    uint32_t bindGroup = 0;         // GPU id of the group-1 bind group (shared, see bindGroups_); 0 until resolved
    uint32_t textures[VRM_TEXTURE_SLOTS] = {};  // texture handles, 0 = none
    uint32_t samplers[VRM_TEXTURE_SLOTS] = {};  // sampler handles, 0 = default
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
  struct Box {
    float lo[3] = {INFINITY, INFINITY, INFINITY};
    float hi[3] = {-INFINITY, -INFINITY, -INFINITY};
    bool empty() const { return !(lo[0] <= hi[0]); }
    void add(const float* p, float reach) {
      for (int k = 0; k < 3; ++k) lo[k] = std::min(lo[k], p[k] - reach), hi[k] = std::max(hi[k], p[k] + reach);
    }
    void add(const Box& b) {
      for (int k = 0; k < 3; ++k) lo[k] = std::min(lo[k], b.lo[k]), hi[k] = std::max(hi[k], b.hi[k]);
    }
  };
  struct Skin {
    std::vector<uint32_t> jointNodes;
    std::vector<math::Mat4> inverseBind;
    Range palette;
    // Per joint: how far its vertices reach from it in bind space (-1 when
    // it moves none). Bounds the skinned mesh for fitting the shadow map.
    std::vector<float> jointRadius;
    // The same, as a box around those vertices in the joint's bind space
    // (empty when it moves none): tight bounds for framing a camera.
    std::vector<Box> jointBox;
  };
  struct TargetRange {
    uint32_t entryStart;
    uint32_t entryCount;
  };
  // Geometry shared by every primitive with the same content (avatars
  // loaded from the same model): source vertices, indices, morph entries.
  struct Mesh {
    uint64_t key[2] = {0, 0};  // content hash
    uint32_t vertexCount = 0;
    uint32_t refs = 0;  // 0 = free slot
    Range source;
    Range indices;
    Range entries;  // all sparse morph entries
    std::vector<TargetRange> targets;
    bool headless = false;  // first person draws `firstPersonIndices` instead
    Range firstPersonIndices;
    // CPU copies of both index lists, for building merged lists.
    std::vector<uint32_t> indexData;
    std::vector<uint32_t> firstPersonData;
    // Worlds without compute: the morph entries, summed on the CPU.
    std::vector<MorphEntry> entryData;
    // Bounds: per skin-local joint the reach of its vertices in bind space
    // (-1: moves none), or for unskinned meshes the reach from the origin.
    std::vector<float> jointRadius;
    float radius = 0;
    std::vector<Box> jointBox;  // as jointRadius, a box per joint
    Box box;  // unskinned meshes
    std::vector<ExtraVertex> extras;  // per vertex, or empty
    // Static, unskinned meshes: the index list is ordered into cells.
    std::vector<MeshCell> cells;
  };
  // One instance of a mesh in one avatar.
  struct Primitive {
    uint32_t node = 0;
    uint32_t skin = 0;      // 1-based, 0 = none
    uint32_t material = 0;  // index into materials_
    uint32_t mesh = 0;      // 1-based index into meshes_, 0 = none
    Range vertices;         // output (skinned) vertices: part of the avatar's vertex block
    Range accum;            // morph accumulator slots (one per vertex), empty if no targets
    Range palette;          // one matrix for non-skinned primitives
    uint32_t morphGroup = 0xffffffffu;
    uint32_t morphSlot = 0xffffffffu;  // into morphFlags_, when the primitive has targets
    bool morphedLastFrame = false;
    uint8_t layers = kLayerFirst | kLayerThird;
    uint32_t cellStart = 0;  // its mesh's cells in Avatar::cellSpheres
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
    float final[VRM_POSE_FLOATS];  // the pose the last frame applied (see vrm_avatar_final_pose)
    float restHipsY = 0;
    float ankleHeight[2] = {0, 0};  // of the left and right foot above the avatar's origin, at rest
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
    uint32_t material;  // index into Avatar::boundMaterials
    uint32_t type;
    float value[4];
  };
  struct UvBind {
    uint32_t material;  // index into Avatar::boundMaterials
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
    // Local matrices and the transforms they were composed from: a node is
    // recomposed only when its transform changes (most never do).
    std::vector<math::Mat4> localMatrices;
    std::vector<float> localTrs;
    std::vector<Skin> skins;
    std::vector<Primitive> primitives;
    std::vector<MorphGroup> morphGroups;
    std::unique_ptr<Humanoid> humanoid;
    std::vector<Expression> expressions;
    std::vector<float> expressionWeights;
    std::vector<float> motion;            // the motion overlay (see vrm_avatar_motion_overlay); empty until asked for
    std::vector<float> nodeMotion;        // per-node overlay (see vrm_avatar_node_motion)
    std::vector<float> nodeMotionSaved;   // scratch: the rotations it stands in for, put back after the frame
    std::vector<float> ik;                // limb goals (see vrm_avatar_ik); empty until asked for
    float ikSaved[VRM_IK_LIMBS][3][4];    // scratch: the rotations IK replaced, put back after the frame
    bool ikApplied[VRM_IK_LIMBS] = {};
    std::vector<float> expressionInput;   // scratch: weights after animations and look-at
    std::vector<float> expressionAccum;   // scratch: animation mixing
    std::vector<float> expressionAccumWeight;
    std::vector<float> expressionOutput;  // scratch: weights after binary + overrides
    std::vector<uint32_t> activeExpressions;  // scratch: non-zero this frame
    std::vector<uint32_t> boundMaterials;  // materials driven by expressions
    struct MaterialScratch {
      float colors[6][4];
      float uv[VRM_TEXTURE_SLOTS][6];
    };
    std::vector<MaterialScratch> materialScratch;  // per bound material
    std::vector<uint32_t> materialExpressions;     // expressions with material binds
    bool materialBindsActive = false;              // one was active last frame
    std::unique_ptr<SpringSystem> springs;
    bool springsEnabled = true;
    std::unique_ptr<ConstraintSystem> constraints;
    bool constraintsEnabled = true;
    std::unique_ptr<LookAt> lookAt;
    float lookInput[2] = {0, 0};  // scratch: yaw and pitch after animations
    std::vector<Action> actionSlots;
    std::vector<float> actionState;  // VRM_ACTION_FLOATS per slot
    uint32_t view = VRM_VIEW_ALL;
    bool castShadow = true;
    bool receiveShadow = true;
    bool visible = true;
    // Scenery: posed and skinned once, then left alone until it changes
    // (`staticDirty`); skipped while its bounding sphere is out of view.
    bool isStatic = false;
    bool staticDirty = true;
    bool culled = false;
    float staticBounds[4] = {0, 0, 0, -1};  // world-space centre and radius; radius < 0: none
    // Scenery: world-space bounding spheres (4 floats) of its meshes' cells.
    uint32_t cellCount = 0;
    std::vector<float> cellSpheres;
    bool hasExtras = false;    // some primitive has a second UV set or colours
    bool extrasDirty = false;  // they are not in the extras buffer yet
    int32_t springLodOverride = VRM_SPRING_LOD_AUTO;
    uint32_t springLod = VRM_SPRING_LOD_FULL;  // level of the last frame
    float springBanked = 0;                    // seconds not yet simulated
    uint32_t springBankedFrames = 0;
    uint32_t lodPhase = 0;                     // staggers avatars on the same level
    // Spring LOD bounds: a sphere around the hips (or the avatar origin),
    // measured once in the first pose seen, in that node's units. -1: stale.
    float lodRadius = -1;
    math::Mat4 transform = math::Mat4::identity();
    // Attached to a node of another avatar (0: free): `transform` is then
    // that node's world matrix times `attachLocal`, set every frame.
    uint32_t parent = 0;
    uint32_t parentNode = 0;
    math::Mat4 attachLocal = math::Mat4::identity();
    // Output vertices of all primitives, one block ordered by merge group:
    // `layoutOrder` lists primitive indices in block order, group g being
    // layoutOrder[groupStarts[g] .. groupStarts[g + 1]).
    Range vertexBlock;
    std::vector<uint32_t> layoutOrder;
    std::vector<uint32_t> groupStarts;
  };
  struct DrawItem {
    const Avatar* avatar;
    const Primitive* primitive;  // the first of a merged group: pipelines and bind group
    bool outline;
    const Range* indices;
    uint32_t vertexBase;
    uint32_t segStart = 0, segCount = 0;  // scenery: its cells, in drawSegments_
  };
  // Part of a static draw's index list, drawn when its sphere is in view.
  struct DrawSegment {
    uint32_t first, count;  // within the draw's index list
    uint32_t sphere;        // into Avatar::cellSpheres, or kNoSphere: always drawn
  };
  static constexpr uint32_t kNoSphere = 0xffffffffu;
  // Index list of a merged group: each part's indices offset by where its
  // vertices sit in the group. Shared by avatars with the same groups.
  struct MergedIndices {
    std::vector<uint32_t> signature;  // (mesh, first person, offset) per part
    Range indices;
    bool used = false;
  };

  Avatar* avatar(uint32_t handle);
  uint32_t newId() { return nextId_++; }
  CommandStream& out() { return inFrame_ ? cmds_ : setup_; }
  void* stage(uint32_t bytes);
  void releaseStaging();
  void createSharedResources();
  uint32_t pipelineFor(uint32_t shader, bool doubleSided, bool blend, bool depthWrite, bool outline);
  uint32_t shadowPipelineFor(uint32_t shader, uint32_t cull, bool alphaTest);
  void ensureShadowMap();
  bool updateShadowCamera();
  void renderShadowMap();
  void assignPipelines(Material& material, const GpuMaterial& gpu);
  static float* colorField(GpuMaterial& gpu, uint32_t type);
  bool allocate(RangeAllocator& arena, std::vector<ArenaBuffer*> buffers, uint32_t count, Range& out);
  void growArena(RangeAllocator& arena, std::vector<ArenaBuffer*> buffers, uint32_t capacity);
  bool ensureCapacity(ArenaBuffer& buffer, uint32_t& capacityBytes, uint32_t bytes);
  void releasePrimitive(Primitive& prim);
  void releaseMesh(uint32_t mesh);
  void emitVertexInputPipeline(uint32_t id, uint32_t shader, uint32_t layout, uint32_t cull, uint32_t flags,
                               uint32_t variant, bool extras);
  void createComputePipelines();
  void createFeedbackPipeline();
  void writeInverseBinds(uint32_t slot, const math::Mat4* matrices, uint32_t count);
  void releaseBindGroup(uint32_t gpuId);
  void packTextures();
  void resolveBindGroups();
  // How many draw items from `first` on can be one instanced draw.
  uint32_t instanceRun(uint32_t first, bool shadow) const;
  void buildChunks();
  const Mesh& meshOf(const Primitive& prim) const { return *meshes_[prim.mesh - 1]; }
  void recreateBindGroups();
  RigNodes rigNodes(Avatar& avatar) {
    return {avatar.parents.data(), avatar.trs.data(), &avatar.transform, static_cast<uint32_t>(avatar.parents.size())};
  }
  const float* animate(Avatar& avatar, float dt);
  void applyHumanoid(Avatar& avatar, const float* pose);
  void applyLookAt(Avatar& avatar);
  const float* overlayPose(Avatar& avatar, const float* pose);
  void overlayExpressions(Avatar& avatar);
  void applyNodeMotion(Avatar& avatar);
  void restoreNodeMotion(Avatar& avatar);
  void applyIk(Avatar& avatar);
  void restoreIk(Avatar& avatar);
  void updateTransforms(Avatar& avatar);
  void updateSprings(Avatar& avatar, float dt, uint32_t frames = 1);
  void runSprings(Avatar& avatar, float dt);
  uint32_t springLevel(Avatar& avatar) const;
  template <typename F>
  void forEachBoundSphere(const Avatar& avatar, F&& f) const;
  void evaluateExpressions(Avatar& avatar);
  void updatePalette(Avatar& avatar);
  void collectMorphs(Avatar& avatar);
  void buildDrawList();
  void layoutAvatar(Avatar& avatar);
  void writeExtras(Avatar& avatar);
  std::vector<ArenaBuffer*> outputBuffers();
  const Range* mergedIndices(const std::vector<uint32_t>& signature);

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
  uint32_t shadowLayout_ = 0;          // group 2 of the main pass: shadow map + comparison sampler
  uint32_t shadowPipelineLayout_ = 0;  // the depth-only pass: groups 0 and 1
  uint32_t shadowTexture_ = 0;
  uint32_t shadowTextureSize_ = 0;
  uint32_t shadowSampler_ = 0;
  uint32_t shadowBindGroup_ = 0;
  vrm_shadow_desc shadow_ = {};
  bool shadowActive_ = false;  // a shadow map was rendered this frame
  uint32_t computeLayout_ = 0;
  uint32_t computePipelineLayout_ = 0;
  uint32_t morphPipeline_ = 0;
  uint32_t skinPipeline_ = 0;
  uint32_t frameUniform_ = 0;
  uint32_t paramsUniform_ = 0;
  uint32_t frameBindGroup_ = 0;
  uint32_t computeBindGroup_ = 0;
  uint32_t paletteShader_ = 0;
  uint32_t paletteLayout_ = 0;
  uint32_t palettePipelineLayout_ = 0;
  uint32_t palettePipeline_ = 0;
  uint32_t paletteBindGroup_ = 0;
  // Worlds without compute (VRM_WORLD_NO_COMPUTE): the palette and morph sums
  // come from the CPU, and a feedback pass per avatar skins its vertex block.
  bool compute_ = true;
  uint32_t feedbackShader_ = 0;
  // The environment as backdrop: groups 0 (frame) and 1 (shadow / environment).
  uint32_t skyShader_ = 0, skyPipelineLayout_ = 0, skyPipeline_ = 0;
  uint32_t feedbackLayout_ = 0;
  uint32_t feedbackPipeline_ = 0;
  uint32_t feedbackBindGroup_ = 0;
  std::vector<float> accumData_;  // 6 floats per accumulator slot
  struct FeedbackRun {
    uint32_t output, count;       // the avatar's vertex block
    uint32_t firstChunk, chunks;  // one chunk per primitive, in output order
    bool scenery;                 // static avatars: skinned only when they change
  };
  // Chunks of animated avatars come first: frames in which no scenery
  // changed skin only those.
  uint32_t dynamicChunks_ = 0;
  uint32_t skinnedCapacity_ = 0;   // of the output arena when scenery was last skinned
  uint32_t lastSkinnedChunks_ = 0;
  uint32_t culledAvatars_ = 0;
  std::vector<FeedbackRun> feedbackRuns_;
  bool bindGroupsDirty_ = true;
  std::vector<std::pair<uint64_t, uint32_t>> pipelines_;  // (key, GPU id); a handful per world
  uint32_t whiteTexture_ = 0;  // a one-layer array holding one white texel
  uint32_t defaultSampler_ = 0;

  // Arenas: GPU buffers addressed by allocator ranges.
  RangeAllocator sourceVertices_;
  ArenaBuffer sourceBuffer_{0, sizeof(SourceVertex), 0, true};
  RangeAllocator outputVertices_;
  ArenaBuffer skinnedBuffer_{0, 32, 0, false};
  // Parallel to the skinned vertices; a stub until some avatar needs it.
  ArenaBuffer extraBuffer_{0, sizeof(ExtraVertex), 0, true};
  bool extrasUsed_ = false;
  RangeAllocator indices_;
  ArenaBuffer indexBuffer_{0, 4, 0, true};
  RangeAllocator accum_;
  ArenaBuffer accumBuffer_{0, 24, 0, false};
  RangeAllocator entries_;
  ArenaBuffer entryBuffer_{0, sizeof(MorphEntry), 0, true};
  RangeAllocator paletteSlots_;
  ArenaBuffer paletteBuffer_{0, 48, 0, false};       // GPU-computed joint matrices (3 rows)
  ArenaBuffer jointWorldBuffer_{0, 48, 0, false};    // uploaded every frame
  ArenaBuffer inverseBindBuffer_{0, 48, 0, true};    // written once per slot

  // Per-frame buffers, grown by doubling.
  ArenaBuffer drawBuffer_{0, 1, 0, false};
  uint32_t drawCapacity_ = 0;
  ArenaBuffer materialBuffer_{0, 1, 0, false};
  uint32_t materialCapacity_ = 0;
  ArenaBuffer activeBuffer_{0, 1, 0, false};
  uint32_t activeCapacity_ = 0;
  ArenaBuffer chunkBuffer_{0, 1, 0, false};
  uint32_t chunkCapacity_ = 0;
  // Per morphing primitive: 1 when a target is active this frame. The skin
  // kernel reads the (atomic) accumulator only then; it is zero otherwise.
  ArenaBuffer morphFlagBuffer_{0, 1, 0, false};
  uint32_t morphFlagCapacity_ = 0;
  std::vector<uint32_t> morphFlags_;
  std::vector<uint32_t> freeMorphSlots_;
  bool morphFlagsDirty_ = true;
  std::vector<GpuChunk> chunks_;
  bool chunksDirty_ = true;
  bool drawListDirty_ = true;
  bool drawsUploadPending_ = true;
  std::vector<std::unique_ptr<Mesh>> meshes_;  // stable addresses: draw items point into them
  std::vector<std::unique_ptr<MergedIndices>> merged_;  // stable addresses too
  bool merging_ = true;
  bool profiling_ = false;

  std::vector<Texture> textures_;
  std::vector<uint32_t> freeTextures_;
  std::vector<uint32_t> pendingTextures_;  // added since the last frame, not yet in an array
  std::vector<TextureArray> textureArrays_;
  bool bindGroupsUnresolved_ = false;      // some live material has no bind group yet
  std::vector<Sampler> samplers_;
  std::vector<uint32_t> freeSamplers_;
  std::vector<SharedSampler> sharedSamplers_;
  std::vector<SharedBindGroup> bindGroups_;
  std::vector<Material> materials_;  // [0] is the default material
  std::vector<uint32_t> freeMaterials_;
  std::vector<GpuMaterial> gpuMaterials_;
  bool materialsDirty_ = true;
  std::vector<Clip> clips_;
  std::vector<std::unique_ptr<Avatar>> avatars_;  // null when destroyed
  std::vector<uint32_t> freeAvatars_;

  // Per-frame data, kept across frames to avoid reallocation.
  std::vector<float> jointWorlds_;  // 12 floats per palette slot, mirrors jointWorldBuffer_
  std::vector<DrawItem> drawList_;
  std::vector<DrawSegment> drawSegments_;
  uint32_t culledCells_ = 0;
  std::vector<GpuDraw> gpuDraws_;
  std::vector<GpuActiveTarget> activeTargets_;
  std::vector<Range> accumToClear_;
  uint32_t entryTotal_ = 0;
  uint32_t drawCalls_ = 0;  // main pass, after instancing
  struct FrameUniform {
    float viewProj[16];
    float view[16];
    float cameraPosition[4];  // xyz, time
    float lightDirection[4];  // towards the light, projection[1][1]
    float lightColor[4];
    float ambient[4];
    float lightViewProj[16];
    float shadow[4];      // bias, normal bias, radius (texels), intensity
    float shadowInfo[4];  // map size, enabled, framebuffer height, tone mapping (VRM_TONE_MAPPING_*)
    float sky[4];         // hemisphere sky colour; w: exposure
    float ground[4];      // hemisphere ground colour; w: light count
    float envSky[4];      // environment gradient, colour x intensity
    float envHorizon[4];
    float envGround[4];
    float envParams[4];   // intensity, the map's last mip level, rotation (turns), mode: 0 off, 1 gradient, 2 map
    float background[4];  // brightness, blur, has map, aspect ratio
    float backdrop[4];    // 1 with a backdrop image, fit (VRM_BACKDROP_*), its aspect ratio
    float fog[4];         // sRGB colour, density
    float fogParams[4];   // near, far, mode (VRM_FOG_*), 0
    float lightPositions[VRM_MAX_LIGHTS][4];   // towards the light, 0 | position, 1 (point) or 2 (spot)
    float lightColors[VRM_MAX_LIGHTS][4];      // rgb; w: cutoff distance
    float lightParams[VRM_MAX_LIGHTS][4];      // decay, cos(outer cone), cos(inner cone)
    float lightDirections[VRM_MAX_LIGHTS][4];  // spot lights: unit vector from where they shine towards them
    float envSH[9][4];    // diffuse light of a prefiltered environment map
  };
  alignas(16) FrameUniform frameUniformData_ = {};
  alignas(16) uint32_t params_[4] = {};

  float camera_[9] = {0.0f, 1.0f, 3.0f, 0.0f, 1.0f, 0.0f, 0.5236f, 0.1f, 100.0f};
  float clear_[4] = {0.07f, 0.08f, 0.11f, 1.0f};
  SpringWind springWind_;
  float springMaxStep_ = 0;
  vrm_spring_lod_desc springLod_ = {0, {0.25f, 0.1f, 0.03f}, 1};
  uint32_t frameIndex_ = 0;
  float frustum_[6][4] = {};  // view planes of this frame (inside: dot >= 0)
  float lodScale_ = 1;        // 1 / tan(fovY / 2)
  float lightDirection_[3] = {-0.57735027f, -0.57735027f, -0.57735027f};  // travel direction
  float lightColor_[3] = {3.14159265f, 3.14159265f, 3.14159265f};
  float ambient_[3] = {0, 0, 0};
  // All lights; [0] is the key light (lightDirection_ / lightColor_ mirror it).
  vrm_light_desc lights_[VRM_MAX_LIGHTS] = {};
  uint32_t lightCount_ = 1;
  float sky_[3] = {0, 0, 0};
  float ground_[3] = {0, 0, 0};
  float exposure_ = 1;
  uint32_t toneMapping_ = VRM_TONE_MAPPING_NONE;
  float fog_[4] = {0, 0, 0, 0};        // sRGB colour, density
  float fogParams_[4] = {0, 0, 0, 0};  // near, far, mode
  vrm_environment_desc environment_ = {};
  uint32_t whiteTexture2D_ = 0;  // stands in for the environment map
  uint32_t envSampler_ = 0;
  // Post-processing: the scene's own target, the bloom's levels (each half
  // the one above) and the passes between them. Made when first enabled.
  vrm_post_desc post_ = {};
  uint32_t postShader_ = 0, postLayout_ = 0, postPipelines_[4] = {}, postUniform_ = 0, postSampler_ = 0;
  uint32_t postScene_ = 0, postWidth_ = 0, postHeight_ = 0, postCompositeGroup_ = 0;
  struct PostLevel {
    uint32_t texture = 0, width = 0, height = 0;
    uint32_t downGroup = 0;  // reads the level above (the scene for the first)
    uint32_t upGroup = 0;    // reads the level below
  };
  std::vector<PostLevel> postLevels_;
  alignas(16) float postUniformData_[16] = {};
  void ensurePostTargets(uint32_t width, uint32_t height);
  void releasePostTargets();
  void renderPost();
  float envSH_[9][3] = {};
  bool hasEnvSH_ = false;
  // An image as the backdrop: bound like the shadow group, the image in the
  // environment map's place.
  uint32_t backdropTexture_ = 0, backdropFit_ = 0, backdropBindGroup_ = 0, backdropSampler_ = 0;
  void bindShadowGroup();
  // Avatar slots in update order: attached avatars after what they hang on.
  std::vector<uint32_t> frameOrder_;
  bool frameOrderDirty_ = true;
  float time_ = 0.0f;
};

}  // namespace vrmjs
