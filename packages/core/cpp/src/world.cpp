#include "world.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>

#include "generated/protocol.h"
#include "generated/shaders.h"

namespace vrmjs {

using namespace protocol;

namespace {

constexpr uint32_t kFrameUniformBytes = 64;
constexpr uint32_t kParamsBytes = 16;
constexpr uint32_t kNone = 0xffffffffu;
constexpr uint32_t kNoMorph = 0xffffffffu;
constexpr uint32_t kWorkgroupSize = 64;
constexpr uint32_t kMaxWorkgroupsPerDimension = 65535;
const uint32_t kWhitePixel = 0xffffffffu;
const char kMorphEntry[] = "morph";
const char kSkinEntry[] = "skin";

constexpr float kMorphEpsilon = 1e-7f;   // smaller deltas are dropped at load
constexpr float kWeightEpsilon = 1e-6f;  // smaller weights are not applied

// Splits `invocations` over a 2D grid of 64-wide workgroups (see ROW in skinning.wgsl).
void dispatchFor(CommandStream& out, uint32_t invocations) {
  const uint32_t groups = (invocations + kWorkgroupSize - 1) / kWorkgroupSize;
  const uint32_t x = std::min(groups, kMaxWorkgroupsPerDimension);
  const uint32_t y = (groups + kMaxWorkgroupsPerDimension - 1) / kMaxWorkgroupsPerDimension;
  out.emit(Op::Dispatch, x, y, 1);
}

}  // namespace

// ---------------------------------------------------------------------------
// Setup

World::World() {
  sourceBuffer_.usage = BufferUsage::Storage | BufferUsage::CopySrc;
  skinnedBuffer_.usage = BufferUsage::Vertex | BufferUsage::Storage;
  uvBuffer_.usage = BufferUsage::Vertex | BufferUsage::CopySrc;
  indexBuffer_.usage = BufferUsage::Index | BufferUsage::CopySrc;
  accumBuffer_.usage = BufferUsage::Storage;
  entryBuffer_.usage = BufferUsage::Storage | BufferUsage::CopySrc;
  paletteBuffer_.usage = BufferUsage::Storage;
  drawBuffer_.usage = BufferUsage::Storage;
  materialBuffer_.usage = BufferUsage::Storage;
  activeBuffer_.usage = BufferUsage::Storage;

  createSharedResources();

  // Material 0 is the default: opaque white, single-sided.
  vrm_material_desc fallback{};
  fallback.baseColor[0] = fallback.baseColor[1] = fallback.baseColor[2] = fallback.baseColor[3] = 1.0f;
  fallback.uvTransform[0] = 1.0f;
  fallback.uvTransform[4] = 1.0f;
  addMaterial(fallback);
}

World::~World() {
  for (void* p : stagingPending_) std::free(p);
  for (void* p : stagingInFlight_) std::free(p);
}

void* World::stage(uint32_t bytes) {
  void* p = std::malloc(bytes ? bytes : 1);
  if (p) stagingPending_.push_back(p);
  return p;
}

void World::releaseStaging() {
  // Everything referenced by the previous frame's stream has been consumed by
  // the host; what setup_ references moves into this frame's stream.
  for (void* p : stagingInFlight_) std::free(p);
  stagingInFlight_.clear();
  stagingInFlight_.swap(stagingPending_);
}

void World::createSharedResources() {
  renderShader_ = newId();
  setup_.emit(Op::CreateShader, renderShader_, CommandStream::ptr(shaders::unlit_wgsl), sizeof shaders::unlit_wgsl - 1);
  skinShader_ = newId();
  setup_.emit(Op::CreateShader, skinShader_, CommandStream::ptr(shaders::skinning_wgsl),
              sizeof shaders::skinning_wgsl - 1);

  frameLayout_ = newId();
  setup_.emit(Op::CreateBindGroupLayout, frameLayout_, 3,
              0, ShaderStage::Vertex, BindingType::UniformBuffer,
              1, ShaderStage::Vertex, BindingType::ReadOnlyStorageBuffer,
              2, ShaderStage::Vertex | ShaderStage::Fragment, BindingType::ReadOnlyStorageBuffer);
  materialLayout_ = newId();
  setup_.emit(Op::CreateBindGroupLayout, materialLayout_, 2,
              0, ShaderStage::Fragment, BindingType::Texture2D,
              1, ShaderStage::Fragment, BindingType::FilteringSampler);
  renderPipelineLayout_ = newId();
  setup_.emit(Op::CreatePipelineLayout, renderPipelineLayout_, 2, frameLayout_, materialLayout_);

  computeLayout_ = newId();
  setup_.emit(Op::CreateBindGroupLayout, computeLayout_, 7,
              0, ShaderStage::Compute, BindingType::UniformBuffer,
              1, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer,
              2, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer,
              3, ShaderStage::Compute, BindingType::StorageBuffer,
              4, ShaderStage::Compute, BindingType::StorageBuffer,
              5, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer,
              6, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer);
  computePipelineLayout_ = newId();
  setup_.emit(Op::CreatePipelineLayout, computePipelineLayout_, 1, computeLayout_);
  morphPipeline_ = newId();
  setup_.emit(Op::CreateComputePipeline, morphPipeline_, skinShader_, computePipelineLayout_,
              CommandStream::ptr(kMorphEntry), sizeof kMorphEntry - 1);
  skinPipeline_ = newId();
  setup_.emit(Op::CreateComputePipeline, skinPipeline_, skinShader_, computePipelineLayout_,
              CommandStream::ptr(kSkinEntry), sizeof kSkinEntry - 1);

  frameUniform_ = newId();
  setup_.emit(Op::CreateBuffer, frameUniform_, BufferUsage::Uniform, kFrameUniformBytes, 0);
  paramsUniform_ = newId();
  setup_.emit(Op::CreateBuffer, paramsUniform_, BufferUsage::Uniform, kParamsBytes, 0);

  // Arenas and per-frame buffers start small and grow on demand.
  growArena(vertices_, {&sourceBuffer_, &skinnedBuffer_, &uvBuffer_}, 4096);
  growArena(indices_, {&indexBuffer_}, 16384);
  growArena(accum_, {&accumBuffer_}, 1024);
  growArena(entries_, {&entryBuffer_}, 1024);
  growArena(paletteSlots_, {&paletteBuffer_}, 256);
  ensureCapacity(drawBuffer_, drawCapacity_, 64 * sizeof(GpuDraw));
  ensureCapacity(materialBuffer_, materialCapacity_, 16 * sizeof(GpuMaterial));
  ensureCapacity(activeBuffer_, activeCapacity_, 64 * sizeof(GpuActiveTarget));

  whiteTexture_ = newId();
  setup_.emit(Op::CreateTexture, whiteTexture_, 0, CommandStream::ptr(&kWhitePixel), 1, 1,
              TextureFormat::Rgba8UnormSrgb, 0);
  defaultSampler_ = newId();
  setup_.emit(Op::CreateSampler, defaultSampler_, FilterMode::Linear, FilterMode::Linear, FilterMode::Linear,
              AddressMode::Repeat, AddressMode::Repeat);
}

void World::growArena(RangeAllocator& arena, std::vector<ArenaBuffer*> buffers, uint32_t capacity) {
  const uint32_t used = arena.highWater();
  for (ArenaBuffer* buffer : buffers) {
    const uint32_t id = newId();
    out().emit(Op::CreateBuffer, id, buffer->usage, capacity * buffer->elementBytes, 0);
    if (buffer->id != 0) {
      if (buffer->preserve && used > 0) {
        out().emit(Op::CopyBuffer, buffer->id, 0, id, 0, used * buffer->elementBytes);
      }
      out().emit(Op::Destroy, ResourceKind::Buffer, buffer->id);
    }
    buffer->id = id;
  }
  arena.grow(capacity);
  bindGroupsDirty_ = true;
}

bool World::allocate(RangeAllocator& arena, std::vector<ArenaBuffer*> buffers, uint32_t count, Range& range) {
  if (arena.allocate(count, range)) return true;
  uint32_t capacity = std::max(arena.capacity(), 1024u);
  while (capacity < arena.capacity() + count) capacity *= 2;
  // Storage bindings are capped (128 MiB by default); stay well inside.
  for (ArenaBuffer* buffer : buffers) {
    if (uint64_t(capacity) * buffer->elementBytes > (128ull << 20)) return false;
  }
  growArena(arena, buffers, capacity);
  return arena.allocate(count, range);
}

bool World::ensureCapacity(ArenaBuffer& buffer, uint32_t& capacityBytes, uint32_t bytes) {
  if (buffer.id != 0 && bytes <= capacityBytes) return false;
  uint32_t capacity = capacityBytes ? capacityBytes : 256;
  while (capacity < bytes) capacity *= 2;
  if (buffer.id != 0) out().emit(Op::Destroy, ResourceKind::Buffer, buffer.id);
  buffer.id = newId();
  capacityBytes = capacity;
  out().emit(Op::CreateBuffer, buffer.id, buffer.usage, capacity, 0);
  bindGroupsDirty_ = true;
  return true;
}

void World::recreateBindGroups() {
  if (frameBindGroup_) cmds_.emit(Op::Destroy, ResourceKind::BindGroup, frameBindGroup_);
  if (computeBindGroup_) cmds_.emit(Op::Destroy, ResourceKind::BindGroup, computeBindGroup_);
  frameBindGroup_ = newId();
  cmds_.emit(Op::CreateBindGroup, frameBindGroup_, frameLayout_, 3,
             0, BindingKind::Buffer, frameUniform_, 0, kFrameUniformBytes,
             1, BindingKind::Buffer, drawBuffer_.id, 0, drawCapacity_,
             2, BindingKind::Buffer, materialBuffer_.id, 0, materialCapacity_);
  computeBindGroup_ = newId();
  cmds_.emit(Op::CreateBindGroup, computeBindGroup_, computeLayout_, 7,
             0, BindingKind::Buffer, paramsUniform_, 0, kParamsBytes,
             1, BindingKind::Buffer, paletteBuffer_.id, 0, paletteSlots_.capacity() * paletteBuffer_.elementBytes,
             2, BindingKind::Buffer, sourceBuffer_.id, 0, vertices_.capacity() * sourceBuffer_.elementBytes,
             3, BindingKind::Buffer, accumBuffer_.id, 0, accum_.capacity() * accumBuffer_.elementBytes,
             4, BindingKind::Buffer, skinnedBuffer_.id, 0, vertices_.capacity() * skinnedBuffer_.elementBytes,
             5, BindingKind::Buffer, entryBuffer_.id, 0, entries_.capacity() * entryBuffer_.elementBytes,
             6, BindingKind::Buffer, activeBuffer_.id, 0, activeCapacity_);
  bindGroupsDirty_ = false;
}

uint32_t World::pipelineFor(bool doubleSided, bool blend, bool depthWrite) {
  const uint32_t key = (doubleSided ? 1u : 0u) | (blend ? 2u : 0u) | (depthWrite ? 4u : 0u);
  if (pipelines_[key] != 0) return pipelines_[key];

  uint32_t flags = PipelineFlags::DepthTest;
  if (depthWrite) flags |= PipelineFlags::DepthWrite;
  if (blend) flags |= PipelineFlags::AlphaBlend;

  // Slot 0: skinned position + normal (written by the skin kernel).
  // Slot 1: texture coordinates (static).
  const uint32_t id = newId();
  out().emit(Op::CreatePipeline, id, renderShader_, renderPipelineLayout_, Topology::TriangleList,
             doubleSided ? CullMode::None : CullMode::Back, flags, 24, 8, 3,
             0, 0, VertexFormat::Float32x3, 0,
             0, 1, VertexFormat::Float32x3, 12,
             1, 2, VertexFormat::Float32x2, 0);
  pipelines_[key] = id;
  return id;
}

// ---------------------------------------------------------------------------
// World-level resources

void World::setCamera(const float* params9) { std::memcpy(camera_, params9, sizeof camera_); }

void World::setClearColor(float r, float g, float b, float a) {
  clear_[0] = r, clear_[1] = g, clear_[2] = b, clear_[3] = a;
}

uint32_t World::addTexture(uint32_t imageSlot, const void* data, uint32_t width, uint32_t height, uint32_t format,
                           uint32_t flags) {
  if (width == 0 || height == 0) return 0;
  if (format != TextureFormat::Rgba8Unorm && format != TextureFormat::Rgba8UnormSrgb) return 0;
  uint32_t dataPtr = 0;
  if (imageSlot == 0) {
    if (!data) return 0;
    const uint64_t bytes = uint64_t(width) * height * 4;
    if (bytes > 0x40000000u) return 0;
    void* copy = stage(static_cast<uint32_t>(bytes));
    if (!copy) return 0;
    std::memcpy(copy, data, bytes);
    dataPtr = CommandStream::ptr(copy);
  }
  const uint32_t id = newId();
  out().emit(Op::CreateTexture, id, imageSlot, dataPtr, width, height, format, flags);
  if (!freeTextures_.empty()) {
    const uint32_t handle = freeTextures_.back();
    freeTextures_.pop_back();
    textures_[handle - 1] = {id};
    return handle;
  }
  textures_.push_back({id});
  return static_cast<uint32_t>(textures_.size());
}

void World::removeTexture(uint32_t handle) {
  if (handle == 0 || handle > textures_.size() || textures_[handle - 1].gpuId == 0) return;
  out().emit(Op::Destroy, ResourceKind::Texture, textures_[handle - 1].gpuId);
  textures_[handle - 1].gpuId = 0;
  freeTextures_.push_back(handle);
}

uint32_t World::addSampler(uint32_t mag, uint32_t min, uint32_t mip, uint32_t addressU, uint32_t addressV) {
  if (mag > FilterMode::Linear || min > FilterMode::Linear || mip > FilterMode::Linear) return 0;
  if (addressU > AddressMode::MirrorRepeat || addressV > AddressMode::MirrorRepeat) return 0;
  const uint32_t id = newId();
  out().emit(Op::CreateSampler, id, mag, min, mip, addressU, addressV);
  if (!freeSamplers_.empty()) {
    const uint32_t handle = freeSamplers_.back();
    freeSamplers_.pop_back();
    samplers_[handle - 1] = {id};
    return handle;
  }
  samplers_.push_back({id});
  return static_cast<uint32_t>(samplers_.size());
}

void World::removeSampler(uint32_t handle) {
  if (handle == 0 || handle > samplers_.size() || samplers_[handle - 1].gpuId == 0) return;
  out().emit(Op::Destroy, ResourceKind::Sampler, samplers_[handle - 1].gpuId);
  samplers_[handle - 1].gpuId = 0;
  freeSamplers_.push_back(handle);
}

uint32_t World::addMaterial(const vrm_material_desc& desc) {
  if (desc.alphaMode > VRM_ALPHA_BLEND) return 0;
  if (desc.baseColorTexture > textures_.size() || desc.sampler > samplers_.size()) return 0;
  if (desc.baseColorTexture && textures_[desc.baseColorTexture - 1].gpuId == 0) return 0;
  if (desc.sampler && samplers_[desc.sampler - 1].gpuId == 0) return 0;

  const bool blend = desc.alphaMode == VRM_ALPHA_BLEND;
  Material material;
  material.alive = true;
  material.blend = blend;
  material.renderQueueOffset = desc.renderQueueOffset;
  material.pipeline = pipelineFor(desc.doubleSided != 0, blend, !blend || desc.depthWrite != 0);
  std::memcpy(material.initialBaseColor, desc.baseColor, sizeof material.initialBaseColor);
  std::memcpy(material.initialUv, desc.uvTransform, sizeof material.initialUv);

  const uint32_t texture = desc.baseColorTexture ? textures_[desc.baseColorTexture - 1].gpuId : whiteTexture_;
  const uint32_t sampler = desc.sampler ? samplers_[desc.sampler - 1].gpuId : defaultSampler_;
  material.bindGroup = newId();
  out().emit(Op::CreateBindGroup, material.bindGroup, materialLayout_, 2,
             0, BindingKind::Texture, texture, 0, 0,
             1, BindingKind::Sampler, sampler, 0, 0);

  GpuMaterial gpu{};
  std::memcpy(gpu.baseColor, desc.baseColor, sizeof gpu.baseColor);
  gpu.uvRow0[0] = desc.uvTransform[0], gpu.uvRow0[1] = desc.uvTransform[1], gpu.uvRow0[2] = desc.uvTransform[2];
  gpu.uvRow1[0] = desc.uvTransform[3], gpu.uvRow1[1] = desc.uvTransform[4], gpu.uvRow1[2] = desc.uvTransform[5];
  gpu.alphaCutoff = desc.alphaCutoff;
  gpu.alphaMode = desc.alphaMode;
  materialsDirty_ = true;

  // Handle n refers to materials_[n]; the default material is index 0.
  if (!freeMaterials_.empty()) {
    const uint32_t handle = freeMaterials_.back();
    freeMaterials_.pop_back();
    materials_[handle] = material;
    gpuMaterials_[handle] = gpu;
    return handle;
  }
  materials_.push_back(material);
  gpuMaterials_.push_back(gpu);
  return static_cast<uint32_t>(materials_.size() - 1);
}

void World::removeMaterial(uint32_t handle) {
  if (handle == 0 || handle >= materials_.size() || !materials_[handle].alive) return;
  out().emit(Op::Destroy, ResourceKind::BindGroup, materials_[handle].bindGroup);
  materials_[handle].alive = false;
  freeMaterials_.push_back(handle);
}

// ---------------------------------------------------------------------------
// Avatars

World::Avatar* World::avatar(uint32_t handle) {
  if (handle == 0 || handle > avatars_.size()) return nullptr;
  return avatars_[handle - 1].get();
}

uint32_t World::createAvatar(uint32_t nodeCount, const int32_t* parents, const float* trs) {
  if (nodeCount == 0 || !parents || !trs) return 0;
  auto created = std::make_unique<Avatar>();
  Avatar& a = *created;
  a.parents.assign(parents, parents + nodeCount);
  a.trs.assign(trs, trs + size_t(nodeCount) * 10);
  a.worldMatrices.resize(nodeCount);

  // Order nodes so every parent precedes its children; reject cycles and
  // out-of-range parents.
  std::vector<uint8_t> state(nodeCount, 0);  // 0 new, 1 visiting, 2 done
  std::vector<uint32_t> chain;
  a.order.reserve(nodeCount);
  for (uint32_t start = 0; start < nodeCount; ++start) {
    chain.clear();
    uint32_t n = start;
    while (state[n] == 0) {
      state[n] = 1;
      chain.push_back(n);
      const int32_t parent = a.parents[n];
      if (parent < 0) break;
      if (static_cast<uint32_t>(parent) >= nodeCount) return 0;
      n = static_cast<uint32_t>(parent);
      if (state[n] == 1) return 0;  // cycle
    }
    for (auto it = chain.rbegin(); it != chain.rend(); ++it) {
      state[*it] = 2;
      a.order.push_back(*it);
    }
  }

  if (!freeAvatars_.empty()) {
    const uint32_t handle = freeAvatars_.back();
    freeAvatars_.pop_back();
    avatars_[handle - 1] = std::move(created);
    return handle;
  }
  avatars_.push_back(std::move(created));
  return static_cast<uint32_t>(avatars_.size());
}

void World::releasePrimitive(Primitive& prim) {
  vertices_.release(prim.vertices);
  indices_.release(prim.indices);
  entries_.release(prim.entries);
  paletteSlots_.release(prim.palette);
  if (prim.accum.count) {
    // The accumulator must be zero for whoever gets these slots next.
    if (prim.morphedLastFrame) {
      out().emit(Op::ClearBuffer, accumBuffer_.id, prim.accum.start * accumBuffer_.elementBytes,
                 prim.accum.count * accumBuffer_.elementBytes);
    }
    accum_.release(prim.accum);
  }
}

void World::destroyAvatar(uint32_t handle) {
  Avatar* a = avatar(handle);
  if (!a) return;
  for (Primitive& prim : a->primitives) releasePrimitive(prim);
  for (Skin& skin : a->skins) paletteSlots_.release(skin.palette);
  avatars_[handle - 1].reset();
  freeAvatars_.push_back(handle);
}

bool World::setAvatarTransform(uint32_t handle, const float* matrix16) {
  Avatar* a = avatar(handle);
  if (!a || !matrix16) return false;
  std::memcpy(a->transform.m, matrix16, sizeof(math::Mat4));
  return true;
}

float* World::nodeTrs(uint32_t handle) {
  Avatar* a = avatar(handle);
  return a ? a->trs.data() : nullptr;
}

uint32_t World::addSkin(uint32_t handle, uint32_t jointCount, const uint32_t* jointNodes, const float* inverseBind) {
  Avatar* a = avatar(handle);
  if (!a || jointCount == 0 || !jointNodes) return 0;
  Skin skin;
  skin.jointNodes.assign(jointNodes, jointNodes + jointCount);
  for (uint32_t node : skin.jointNodes) {
    if (node >= a->parents.size()) return 0;
  }
  skin.inverseBind.resize(jointCount, math::Mat4::identity());
  if (inverseBind) std::memcpy(skin.inverseBind.data(), inverseBind, size_t(jointCount) * sizeof(math::Mat4));
  if (!allocate(paletteSlots_, {&paletteBuffer_}, jointCount, skin.palette)) return 0;
  a->skins.push_back(std::move(skin));
  return static_cast<uint32_t>(a->skins.size());
}

uint32_t World::addPrimitive(uint32_t handle, const vrm_primitive_desc& desc) {
  Avatar* a = avatar(handle);
  if (!a) return 0;
  const uint32_t n = desc.vertexCount;
  if (n == 0 || !desc.positions || n > (64u << 20) / sizeof(SourceVertex)) return 0;
  if (desc.material >= materials_.size() || !materials_[desc.material].alive) return 0;
  if (desc.skin > a->skins.size()) return 0;
  if (desc.node >= a->parents.size()) return 0;
  if (desc.skin != 0 && (!desc.joints || !desc.weights)) return 0;
  if (desc.indices && desc.indexSize != 2 && desc.indexSize != 4) return 0;
  if (desc.indices && desc.indexCount == 0) return 0;
  if (desc.morphTargetCount > 0 && !desc.morphPositions && !desc.morphNormals) return 0;
  if (desc.morphTargetCount > 4096) return 0;

  // Validate indices before allocating anything.
  if (desc.indices) {
    for (uint32_t i = 0; i < desc.indexCount; ++i) {
      const uint32_t index = desc.indexSize == 2 ? static_cast<const uint16_t*>(desc.indices)[i]
                                                 : static_cast<const uint32_t*>(desc.indices)[i];
      if (index >= n) return 0;
    }
  }

  // Count the non-zero morph deltas: only those are stored.
  const uint32_t targetCount = desc.morphTargetCount;
  auto nonZero = [&](uint32_t t, uint32_t v) {
    const size_t base = (size_t(t) * n + v) * 3;
    for (int c = 0; c < 3; ++c) {
      if (desc.morphPositions && std::fabs(desc.morphPositions[base + c]) > kMorphEpsilon) return true;
      if (desc.morphNormals && std::fabs(desc.morphNormals[base + c]) > kMorphEpsilon) return true;
    }
    return false;
  };
  uint32_t entryCount = 0;
  for (uint32_t t = 0; t < targetCount; ++t) {
    for (uint32_t v = 0; v < n; ++v) entryCount += nonZero(t, v) ? 1 : 0;
  }

  Primitive prim;
  prim.node = desc.node;
  prim.skin = desc.skin;
  prim.material = desc.material;
  const uint32_t indexCount = desc.indices ? desc.indexCount : n;
  bool ok = allocate(vertices_, {&sourceBuffer_, &skinnedBuffer_, &uvBuffer_}, n, prim.vertices) &&
            allocate(indices_, {&indexBuffer_}, indexCount, prim.indices);
  if (ok && !desc.skin) ok = allocate(paletteSlots_, {&paletteBuffer_}, 1, prim.palette);
  if (ok && targetCount > 0) {
    ok = allocate(accum_, {&accumBuffer_}, n, prim.accum) && allocate(entries_, {&entryBuffer_}, entryCount, prim.entries);
  }
  auto* source = ok ? static_cast<SourceVertex*>(stage(n * sizeof(SourceVertex))) : nullptr;
  auto* uvs = source ? static_cast<float*>(stage(n * 8)) : nullptr;
  auto* indices = uvs ? static_cast<uint32_t*>(stage(indexCount * 4)) : nullptr;
  auto* entries = indices && entryCount ? static_cast<MorphEntry*>(stage(entryCount * sizeof(MorphEntry))) : nullptr;
  if (!indices || (entryCount && !entries)) {
    releasePrimitive(prim);
    return 0;
  }

  const uint32_t paletteBase = desc.skin ? a->skins[desc.skin - 1].palette.start : prim.palette.start;
  const uint32_t jointLimit = desc.skin ? static_cast<uint32_t>(a->skins[desc.skin - 1].jointNodes.size()) : 1;
  for (uint32_t v = 0; v < n; ++v) {
    SourceVertex& out = source[v];
    std::memcpy(out.position, desc.positions + v * 3, sizeof out.position);
    if (desc.normals) {
      std::memcpy(out.normal, desc.normals + v * 3, sizeof out.normal);
    } else {
      out.normal[0] = 0, out.normal[1] = 1, out.normal[2] = 0;
    }
    uvs[v * 2] = desc.uvs ? desc.uvs[v * 2] : 0.0f;
    uvs[v * 2 + 1] = desc.uvs ? desc.uvs[v * 2 + 1] : 0.0f;
    out.morphSlot = targetCount ? prim.accum.start + v : kNoMorph;
    out.pad = 0;

    // Drop out-of-range joints and non-positive weights, renormalize the
    // rest to sum to 1, then quantize so the quantized weights also sum to 1.
    uint16_t q[4] = {65535, 0, 0, 0};
    uint32_t joints[4] = {0, 0, 0, 0};
    if (desc.skin) {
      float w[4];
      float sum = 0;
      for (int k = 0; k < 4; ++k) {
        const uint16_t joint = desc.joints[v * 4 + k];
        const float weight = desc.weights[v * 4 + k];
        const bool valid = joint < jointLimit && weight > 0.0f && std::isfinite(weight);
        joints[k] = valid ? joint : 0;
        w[k] = valid ? weight : 0.0f;
        sum += w[k];
      }
      if (sum > 0.0f) {
        int largest = 0;
        int total = 0;
        for (int k = 0; k < 4; ++k) {
          q[k] = static_cast<uint16_t>(std::lround(w[k] / sum * 65535.0f));
          total += q[k];
          if (w[k] > w[largest]) largest = k;
        }
        q[largest] = static_cast<uint16_t>(q[largest] + (65535 - total));
      } else {
        joints[0] = joints[1] = joints[2] = joints[3] = 0;
      }
    }
    for (int k = 0; k < 4; ++k) out.joints[k] = paletteBase + joints[k];
    out.weights[0] = uint32_t(q[0]) | (uint32_t(q[1]) << 16);
    out.weights[1] = uint32_t(q[2]) | (uint32_t(q[3]) << 16);
  }

  for (uint32_t i = 0; i < indexCount; ++i) {
    if (!desc.indices) {
      indices[i] = i;
    } else {
      indices[i] = desc.indexSize == 2 ? static_cast<const uint16_t*>(desc.indices)[i]
                                       : static_cast<const uint32_t*>(desc.indices)[i];
    }
  }

  if (targetCount > 0) {
    uint32_t written = 0;
    prim.targets.reserve(targetCount);
    for (uint32_t t = 0; t < targetCount; ++t) {
      const uint32_t start = written;
      for (uint32_t v = 0; v < n; ++v) {
        if (!nonZero(t, v)) continue;
        MorphEntry& e = entries[written++];
        const size_t base = (size_t(t) * n + v) * 3;
        e.slot = prim.accum.start + v;
        for (int c = 0; c < 3; ++c) {
          e.position[c] = desc.morphPositions ? desc.morphPositions[base + c] : 0.0f;
          e.normal[c] = desc.morphNormals ? desc.morphNormals[base + c] : 0.0f;
        }
      }
      prim.targets.push_back({prim.entries.start + start, written - start});
    }

    // Morph weights live per mesh node, shared by all its primitives.
    uint32_t group = kNone;
    for (uint32_t g = 0; g < a->morphGroups.size(); ++g) {
      if (a->morphGroups[g].node == desc.node) group = g;
    }
    if (group == kNone) {
      a->morphGroups.push_back({desc.node, {}, {}});
      group = static_cast<uint32_t>(a->morphGroups.size() - 1);
    }
    MorphGroup& mg = a->morphGroups[group];
    if (mg.base.size() < targetCount) {
      mg.base.resize(targetCount, 0.0f);
      mg.final.resize(targetCount, 0.0f);
    }
    prim.morphGroup = group;
  }

  CommandStream& o = out();
  o.emit(Op::WriteBuffer, sourceBuffer_.id, prim.vertices.start * sourceBuffer_.elementBytes, CommandStream::ptr(source),
         n * sourceBuffer_.elementBytes);
  o.emit(Op::WriteBuffer, uvBuffer_.id, prim.vertices.start * uvBuffer_.elementBytes, CommandStream::ptr(uvs),
         n * uvBuffer_.elementBytes);
  o.emit(Op::WriteBuffer, indexBuffer_.id, prim.indices.start * 4, CommandStream::ptr(indices), indexCount * 4);
  if (entryCount) {
    o.emit(Op::WriteBuffer, entryBuffer_.id, prim.entries.start * entryBuffer_.elementBytes,
           CommandStream::ptr(entries), entryCount * entryBuffer_.elementBytes);
  }

  a->primitives.push_back(std::move(prim));
  return static_cast<uint32_t>(a->primitives.size());
}

bool World::setMorphWeight(uint32_t handle, uint32_t node, uint32_t index, float weight) {
  Avatar* a = avatar(handle);
  if (!a || !std::isfinite(weight)) return false;
  for (MorphGroup& group : a->morphGroups) {
    if (group.node == node && index < group.base.size()) {
      group.base[index] = weight;
      return true;
    }
  }
  return false;
}

float World::morphWeight(uint32_t handle, uint32_t node, uint32_t index) const {
  if (handle == 0 || handle > avatars_.size() || !avatars_[handle - 1]) return 0;
  for (const MorphGroup& group : avatars_[handle - 1]->morphGroups) {
    if (group.node == node && index < group.final.size()) return group.final[index];
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Humanoid

bool World::setHumanoid(uint32_t handle, const int32_t* boneNodes) {
  Avatar* a = avatar(handle);
  if (!a || !boneNodes) return false;
  const uint32_t nodeCount = static_cast<uint32_t>(a->parents.size());
  std::vector<uint8_t> used(nodeCount, 0);
  for (int b = 0; b < VRM_HUMAN_BONE_COUNT; ++b) {
    const int32_t node = boneNodes[b];
    if (node < 0) continue;
    if (static_cast<uint32_t>(node) >= nodeCount || used[node]) return false;
    used[node] = 1;
  }
  if (boneNodes[0] < 0) return false;  // hips is required

  // Rest pose: the node transforms as they are now, in avatar space.
  std::vector<math::Mat4> rest(nodeCount);
  for (uint32_t node : a->order) {
    const float* t = &a->trs[size_t(node) * 10];
    const math::Mat4 local = math::compose(t, t + 3, t + 7);
    const int32_t parent = a->parents[node];
    rest[node] = parent < 0 ? local : math::mul(rest[parent], local);
  }

  auto h = std::make_unique<Humanoid>();
  for (int b = 0; b < VRM_HUMAN_BONE_COUNT; ++b) {
    const int32_t node = boneNodes[b];
    h->boneNodes[b] = node;
    h->pose[b * 4 + 0] = h->pose[b * 4 + 1] = h->pose[b * 4 + 2] = 0.0f;
    h->pose[b * 4 + 3] = 1.0f;
    if (node < 0) continue;
    const float* t = &a->trs[size_t(node) * 10];
    h->restLocal[b] = math::normalize({t[3], t[4], t[5], t[6]});
    const int32_t parent = a->parents[node];
    h->parentWorldRest[b] = parent < 0 ? math::Quat::identity() : math::rotationOf(rest[parent]);
  }
  const int32_t hips = boneNodes[0];
  const int32_t hipsParent = a->parents[hips];
  h->hipsParentInverseRest = hipsParent < 0 ? math::Mat4::identity() : math::inverseAffine(rest[hipsParent]);
  float* hipsPosition = h->pose + VRM_HUMAN_BONE_COUNT * 4;
  hipsPosition[0] = rest[hips].m[12];
  hipsPosition[1] = rest[hips].m[13];
  hipsPosition[2] = rest[hips].m[14];
  hipsPosition[3] = 0.0f;
  a->humanoid = std::move(h);
  return true;
}

float* World::pose(uint32_t handle) {
  Avatar* a = avatar(handle);
  return a && a->humanoid ? a->humanoid->pose : nullptr;
}

void World::setHumanoidEnabled(uint32_t handle, bool enabled) {
  Avatar* a = avatar(handle);
  if (a && a->humanoid) a->humanoid->enabled = enabled;
}

void World::applyHumanoid(Avatar& a) {
  Humanoid& h = *a.humanoid;
  // Same mapping as three-vrm's normalized rig: a normalized rotation is
  // expressed in a frame aligned with the parent's rest orientation, so
  //   local = parentRest^-1 * normalized * parentRest * restLocal.
  for (int b = 0; b < VRM_HUMAN_BONE_COUNT; ++b) {
    const int32_t node = h.boneNodes[b];
    if (node < 0) continue;
    const float* p = h.pose + b * 4;
    const math::Quat normalized = math::normalize({p[0], p[1], p[2], p[3]});
    const math::Quat& parent = h.parentWorldRest[b];
    const math::Quat local =
        math::mul(math::mul(math::mul(math::conjugate(parent), normalized), parent), h.restLocal[b]);
    float* trs = &a.trs[size_t(node) * 10];
    trs[3] = local.x, trs[4] = local.y, trs[5] = local.z, trs[6] = local.w;
  }
  // The normalized hips position is in avatar space; convert it into the
  // hips parent's (rest) space.
  math::transformPoint(h.hipsParentInverseRest, h.pose + VRM_HUMAN_BONE_COUNT * 4,
                       &a.trs[size_t(h.boneNodes[0]) * 10]);
}

// ---------------------------------------------------------------------------
// Expressions

uint32_t World::addExpression(uint32_t handle, const vrm_expression_desc& desc) {
  Avatar* a = avatar(handle);
  if (!a) return 0;
  if (desc.group > VRM_EXPRESSION_GROUP_MOUTH) return 0;
  if (desc.overrideBlink > VRM_OVERRIDE_BLEND || desc.overrideLookAt > VRM_OVERRIDE_BLEND ||
      desc.overrideMouth > VRM_OVERRIDE_BLEND) {
    return 0;
  }
  if ((desc.morphBindCount && (!desc.morphBindTargets || !desc.morphBindWeights)) ||
      (desc.colorBindCount && (!desc.colorBindMaterials || !desc.colorBindTypes || !desc.colorBindValues)) ||
      (desc.uvBindCount && (!desc.uvBindMaterials || !desc.uvBindScaleOffset))) {
    return 0;
  }

  Expression e;
  e.group = desc.group;
  e.binary = desc.isBinary != 0;
  e.overrides[0] = desc.overrideBlink;
  e.overrides[1] = desc.overrideLookAt;
  e.overrides[2] = desc.overrideMouth;

  // Binds that point at nodes without morph targets, or past the target
  // count, cannot do anything; they are dropped rather than failing the load.
  for (uint32_t i = 0; i < desc.morphBindCount; ++i) {
    const uint32_t node = desc.morphBindTargets[i * 2];
    const uint32_t index = desc.morphBindTargets[i * 2 + 1];
    for (uint32_t g = 0; g < a->morphGroups.size(); ++g) {
      if (a->morphGroups[g].node == node && index < a->morphGroups[g].base.size()) {
        e.morphBinds.push_back({g, index, desc.morphBindWeights[i]});
      }
    }
  }
  auto bindMaterial = [&](uint32_t material) {
    if (material == 0 || material >= materials_.size() || !materials_[material].alive) return false;
    if (std::find(a->boundMaterials.begin(), a->boundMaterials.end(), material) == a->boundMaterials.end()) {
      a->boundMaterials.push_back(material);
    }
    return true;
  };
  for (uint32_t i = 0; i < desc.colorBindCount; ++i) {
    if (desc.colorBindTypes[i] > VRM_COLOR_BIND_OUTLINE || !bindMaterial(desc.colorBindMaterials[i])) continue;
    ColorBind bind{desc.colorBindMaterials[i], desc.colorBindTypes[i], {}};
    std::memcpy(bind.value, desc.colorBindValues + i * 4, sizeof bind.value);
    e.colorBinds.push_back(bind);
  }
  for (uint32_t i = 0; i < desc.uvBindCount; ++i) {
    if (!bindMaterial(desc.uvBindMaterials[i])) continue;
    const float* so = desc.uvBindScaleOffset + i * 4;
    e.uvBinds.push_back({desc.uvBindMaterials[i], {so[0], so[1]}, {so[2], so[3]}});
  }

  a->expressions.push_back(std::move(e));
  a->expressionWeights.push_back(0.0f);
  a->expressionOutput.push_back(0.0f);
  return static_cast<uint32_t>(a->expressions.size());
}

float* World::expressionWeights(uint32_t handle) {
  Avatar* a = avatar(handle);
  return a && !a->expressionWeights.empty() ? a->expressionWeights.data() : nullptr;
}

void World::evaluateExpressions(Avatar& a) {
  for (MorphGroup& group : a.morphGroups) group.final = group.base;
  const size_t count = a.expressions.size();
  if (count == 0) return;

  // Binary expressions snap at 0.5. Then, as in three-vrm, each overriding
  // expression reduces its group's multiplier: 'block' by 1 when active,
  // 'blend' by its weight.
  float multiplier[4] = {1, 1, 1, 1};  // indexed by VRM_EXPRESSION_GROUP_*
  for (size_t i = 0; i < count; ++i) {
    const Expression& e = a.expressions[i];
    float w = a.expressionWeights[i];
    if (!std::isfinite(w)) w = 0;
    if (e.binary) w = w > 0.5f ? 1.0f : 0.0f;
    a.expressionOutput[i] = w;
    for (int k = 0; k < 3; ++k) {
      if (e.overrides[k] == VRM_OVERRIDE_BLOCK) multiplier[k + 1] -= w > 0 ? 1.0f : 0.0f;
      if (e.overrides[k] == VRM_OVERRIDE_BLEND) multiplier[k + 1] -= w;
    }
  }
  for (float& m : multiplier) m = std::max(m, 0.0f);
  multiplier[0] = 1.0f;

  for (size_t i = 0; i < count; ++i) {
    const Expression& e = a.expressions[i];
    const float w = a.expressionOutput[i] * multiplier[e.group];
    a.expressionOutput[i] = w;
    if (w == 0.0f) continue;
    for (const MorphBind& bind : e.morphBinds) a.morphGroups[bind.group].final[bind.index] += w * bind.weight;
  }

  // Materials: initial value plus each expression's weighted delta.
  for (uint32_t m : a.boundMaterials) {
    if (!materials_[m].alive) continue;
    const Material& mat = materials_[m];
    float color[4];
    std::memcpy(color, mat.initialBaseColor, sizeof color);
    float scale[2] = {mat.initialUv[0], mat.initialUv[4]};
    float offset[2] = {mat.initialUv[2], mat.initialUv[5]};
    for (size_t i = 0; i < count; ++i) {
      const float w = a.expressionOutput[i];
      if (w == 0.0f) continue;
      for (const ColorBind& bind : a.expressions[i].colorBinds) {
        // Only the base colour exists until MToon (milestone M4); the other
        // bind types are kept and will apply once their properties exist.
        if (bind.material != m || bind.type != VRM_COLOR_BIND_COLOR) continue;
        for (int c = 0; c < 4; ++c) color[c] += (bind.value[c] - mat.initialBaseColor[c]) * w;
      }
      for (const UvBind& bind : a.expressions[i].uvBinds) {
        if (bind.material != m) continue;
        scale[0] += (bind.scale[0] - mat.initialUv[0]) * w;
        scale[1] += (bind.scale[1] - mat.initialUv[4]) * w;
        offset[0] += (bind.offset[0] - mat.initialUv[2]) * w;
        offset[1] += (bind.offset[1] - mat.initialUv[5]) * w;
      }
    }
    GpuMaterial& gpu = gpuMaterials_[m];
    const float row0[3] = {scale[0], mat.initialUv[1], offset[0]};
    const float row1[3] = {mat.initialUv[3], scale[1], offset[1]};
    if (std::memcmp(gpu.baseColor, color, sizeof color) != 0 || std::memcmp(gpu.uvRow0, row0, sizeof row0) != 0 ||
        std::memcmp(gpu.uvRow1, row1, sizeof row1) != 0) {
      std::memcpy(gpu.baseColor, color, sizeof color);
      std::memcpy(gpu.uvRow0, row0, sizeof row0);
      std::memcpy(gpu.uvRow1, row1, sizeof row1);
      materialsDirty_ = true;
    }
  }
}

// ---------------------------------------------------------------------------
// Spring bones

uint32_t World::addSpringCollider(uint32_t handle, const vrm_spring_collider_desc& desc) {
  Avatar* a = avatar(handle);
  if (!a) return 0;
  if (!a->springs) a->springs = std::make_unique<SpringSystem>(static_cast<uint32_t>(a->parents.size()));
  SpringCollider c{};
  c.node = desc.node;
  c.shape = desc.shape;
  std::memcpy(c.offset, desc.offset, sizeof c.offset);
  c.radius = desc.radius;
  std::memcpy(c.tail, desc.tail, sizeof c.tail);
  c.inside = desc.inside != 0;
  return a->springs->addCollider(c);
}

uint32_t World::addSpring(uint32_t handle, const vrm_spring_desc& desc) {
  Avatar* a = avatar(handle);
  if (!a || desc.jointCount < 2 || desc.jointCount > 4096 || !desc.jointNodes || !desc.jointParams) return 0;
  if (!a->springs) a->springs = std::make_unique<SpringSystem>(static_cast<uint32_t>(a->parents.size()));
  std::vector<SpringParams> params(desc.jointCount);
  static_assert(sizeof(SpringParams) == VRM_SPRING_PARAM_FLOATS * sizeof(float));
  std::memcpy(params.data(), desc.jointParams, params.size() * sizeof(SpringParams));
  return a->springs->addSpring(desc.jointCount, desc.jointNodes, params.data(), desc.colliderCount, desc.colliders,
                               desc.center, a->parents.data(), a->trs.data());
}

float* World::springParams(uint32_t handle) {
  Avatar* a = avatar(handle);
  return a && a->springs ? reinterpret_cast<float*>(a->springs->params()) : nullptr;
}

void World::resetSprings(uint32_t handle) {
  Avatar* a = avatar(handle);
  if (a && a->springs) a->springs->reset();
}

void World::setSpringsEnabled(uint32_t handle, bool enabled) {
  Avatar* a = avatar(handle);
  if (!a) return;
  // Re-enabling settles the joints, so they do not snap from a stale state.
  if (enabled && !a->springsEnabled && a->springs) a->springs->reset();
  a->springsEnabled = enabled;
}

void World::updateSprings(Avatar& a, float dt) {
  const SpringNodes nodes{a.parents.data(), a.trs.data(), a.worldMatrices.data(), &a.transform, a.order.data(),
                          static_cast<uint32_t>(a.parents.size())};
  a.springs->update(dt, springForce_, springMaxStep_, nodes);
}

// ---------------------------------------------------------------------------
// Per frame

void World::updateTransforms(Avatar& a) {
  for (uint32_t node : a.order) {
    const float* trs = &a.trs[size_t(node) * 10];
    const math::Mat4 local = math::compose(trs, trs + 3, trs + 7);
    const int32_t parent = a.parents[node];
    const math::Mat4& parentWorld = parent < 0 ? a.transform : a.worldMatrices[parent];
    math::mul(parentWorld.m, local.m, a.worldMatrices[node].m);
  }
}

void World::updatePalette(Avatar& a) {
  // Joint matrix = joint world transform x inverse bind matrix. The mesh
  // node's own transform does not apply to skinned meshes.
  for (const Skin& skin : a.skins) {
    for (size_t j = 0; j < skin.jointNodes.size(); ++j) {
      math::mul(a.worldMatrices[skin.jointNodes[j]].m, skin.inverseBind[j].m, &palette_[(skin.palette.start + j) * 16]);
    }
  }
  for (const Primitive& prim : a.primitives) {
    if (prim.palette.count) std::memcpy(&palette_[prim.palette.start * 16], a.worldMatrices[prim.node].m, 64);
  }
}

void World::collectMorphs(Avatar& a) {
  for (Primitive& prim : a.primitives) {
    if (prim.morphGroup == kNone) continue;
    const std::vector<float>& weights = a.morphGroups[prim.morphGroup].final;
    bool morphed = false;
    for (size_t t = 0; t < prim.targets.size(); ++t) {
      const float w = weights[t];
      if (std::fabs(w) < kWeightEpsilon || prim.targets[t].entryCount == 0) continue;
      activeTargets_.push_back({prim.targets[t].entryStart, prim.targets[t].entryCount, entryTotal_, w});
      entryTotal_ += prim.targets[t].entryCount;
      morphed = true;
    }
    // Clear what this frame writes, and what the last frame left behind.
    if (morphed || prim.morphedLastFrame) accumToClear_.push_back(prim.accum);
    prim.morphedLastFrame = morphed;
  }
}

void World::buildDrawList() {
  drawList_.clear();
  for (const auto& a : avatars_) {
    if (!a) continue;
    for (const Primitive& prim : a->primitives) drawList_.push_back({a.get(), &prim});
  }

  // Opaque and masked first, grouped by pipeline then material to minimise
  // state changes; blended last, by render queue offset, then load order.
  std::stable_sort(drawList_.begin(), drawList_.end(), [this](const DrawItem& a, const DrawItem& b) {
    const Material& ma = materials_[a.primitive->material];
    const Material& mb = materials_[b.primitive->material];
    if (ma.blend != mb.blend) return !ma.blend;
    if (ma.blend) return ma.renderQueueOffset < mb.renderQueueOffset;
    if (ma.pipeline != mb.pipeline) return ma.pipeline < mb.pipeline;
    return a.primitive->material < b.primitive->material;
  });

  gpuDraws_.resize(drawList_.size());
  for (size_t i = 0; i < drawList_.size(); ++i) gpuDraws_[i] = {drawList_[i].primitive->material, {0, 0, 0}};
}

void World::frame(float dt, uint32_t width, uint32_t height) {
  releaseStaging();
  cmds_.clear();
  cmds_.append(setup_);
  setup_.clear();
  inFrame_ = true;
  time_ += dt;

  const float aspect = height > 0 ? static_cast<float>(width) / static_cast<float>(height) : 1.0f;
  const math::Mat4 proj = math::perspective(camera_[6], aspect, camera_[7], camera_[8]);
  const math::Mat4 view = math::lookAt(camera_, camera_ + 3);
  math::mul(proj.m, view.m, viewProj_);

  // CPU side: pose -> node transforms -> expressions -> joint palette -> morphs.
  palette_.resize(size_t(paletteSlots_.highWater()) * 16);
  activeTargets_.clear();
  accumToClear_.clear();
  entryTotal_ = 0;
  for (const auto& a : avatars_) {
    if (!a) continue;
    if (a->humanoid && a->humanoid->enabled) applyHumanoid(*a);
    updateTransforms(*a);
    if (a->springs && a->springsEnabled) updateSprings(*a, dt);
    evaluateExpressions(*a);
    updatePalette(*a);
    collectMorphs(*a);
  }
  buildDrawList();

  ensureCapacity(drawBuffer_, drawCapacity_, static_cast<uint32_t>(gpuDraws_.size() * sizeof(GpuDraw)));
  if (ensureCapacity(materialBuffer_, materialCapacity_, static_cast<uint32_t>(gpuMaterials_.size() * sizeof(GpuMaterial)))) {
    materialsDirty_ = true;
  }
  ensureCapacity(activeBuffer_, activeCapacity_, static_cast<uint32_t>(activeTargets_.size() * sizeof(GpuActiveTarget)));
  if (bindGroupsDirty_) recreateBindGroups();

  const uint32_t vertexCount = vertices_.highWater();
  params_[0] = vertexCount;
  params_[1] = entryTotal_;
  params_[2] = static_cast<uint32_t>(activeTargets_.size());
  params_[3] = 0;

  cmds_.emit(Op::WriteBuffer, frameUniform_, 0, CommandStream::ptr(viewProj_), kFrameUniformBytes);
  cmds_.emit(Op::WriteBuffer, paramsUniform_, 0, CommandStream::ptr(params_), kParamsBytes);
  if (!palette_.empty()) {
    cmds_.emit(Op::WriteBuffer, paletteBuffer_.id, 0, CommandStream::ptr(palette_.data()),
               static_cast<uint32_t>(palette_.size() * sizeof(float)));
  }
  if (!gpuDraws_.empty()) {
    cmds_.emit(Op::WriteBuffer, drawBuffer_.id, 0, CommandStream::ptr(gpuDraws_.data()),
               static_cast<uint32_t>(gpuDraws_.size() * sizeof(GpuDraw)));
  }
  if (materialsDirty_) {
    cmds_.emit(Op::WriteBuffer, materialBuffer_.id, 0, CommandStream::ptr(gpuMaterials_.data()),
               static_cast<uint32_t>(gpuMaterials_.size() * sizeof(GpuMaterial)));
    materialsDirty_ = false;
  }
  if (!activeTargets_.empty()) {
    cmds_.emit(Op::WriteBuffer, activeBuffer_.id, 0, CommandStream::ptr(activeTargets_.data()),
               static_cast<uint32_t>(activeTargets_.size() * sizeof(GpuActiveTarget)));
  }
  for (const Range& range : accumToClear_) {
    cmds_.emit(Op::ClearBuffer, accumBuffer_.id, range.start * accumBuffer_.elementBytes,
               range.count * accumBuffer_.elementBytes);
  }

  // GPU vertex processing: morph, then skin every vertex once.
  if (vertexCount > 0) {
    cmds_.emit(Op::BeginComputePass);
    cmds_.emit(Op::SetBindGroup, 0, computeBindGroup_);
    if (entryTotal_ > 0) {
      cmds_.emit(Op::SetPipeline, morphPipeline_);
      dispatchFor(cmds_, entryTotal_);
    }
    cmds_.emit(Op::SetPipeline, skinPipeline_);
    dispatchFor(cmds_, vertexCount);
    cmds_.emit(Op::EndComputePass);
  }

  cmds_.emit(Op::BeginPass, Target::Surface, PassFlags::ClearColor | PassFlags::ClearDepth,
             CommandStream::f32(clear_[0]), CommandStream::f32(clear_[1]), CommandStream::f32(clear_[2]),
             CommandStream::f32(clear_[3]), CommandStream::f32(1.0f));
  if (!drawList_.empty()) {
    cmds_.emit(Op::SetBindGroup, 0, frameBindGroup_);
    cmds_.emit(Op::SetVertexBuffer, 0, skinnedBuffer_.id, 0);
    cmds_.emit(Op::SetVertexBuffer, 1, uvBuffer_.id, 0);
    cmds_.emit(Op::SetIndexBuffer, indexBuffer_.id, IndexFormat::Uint32, 0);
    uint32_t pipeline = 0, material = kNone;
    for (uint32_t i = 0; i < drawList_.size(); ++i) {
      const Primitive& prim = *drawList_[i].primitive;
      const Material& mat = materials_[prim.material];
      if (mat.pipeline != pipeline) {
        pipeline = mat.pipeline;
        cmds_.emit(Op::SetPipeline, pipeline);
      }
      if (prim.material != material) {
        material = prim.material;
        cmds_.emit(Op::SetBindGroup, 1, mat.bindGroup);
      }
      cmds_.emit(Op::DrawIndexed, prim.indices.count, 1, prim.indices.start, prim.vertices.start, i);
    }
  }
  cmds_.emit(Op::EndPass);
  inFrame_ = false;
}

}  // namespace vrmjs
