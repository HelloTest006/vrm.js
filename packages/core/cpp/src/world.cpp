#include "world.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <string_view>

#include "generated/protocol.h"
#include "generated/shaders.h"

namespace vrmjs {

using namespace protocol;

namespace {

constexpr uint32_t kFrameUniformBytes = 192;
constexpr uint32_t kParamsBytes = 16;
constexpr uint32_t kNone = 0xffffffffu;
constexpr uint32_t kNoMorph = 0xffffffffu;
constexpr uint32_t kWorkgroupSize = 64;
constexpr uint32_t kMaxWorkgroupsPerDimension = 65535;
const uint32_t kWhitePixel = 0xffffffffu;
const char kMorphEntry[] = "morph";
const char kSkinEntry[] = "skin";
constexpr uint32_t kFlagDoubleSided = 0x10000u;
constexpr uint32_t kOutlineVariant = 1;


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

// Splices custom hook functions into the material shader template: each
// "//#hook name" ... "//#end" block whose function the user code defines is
// dropped, and the user code is appended.
std::string composeShader(const char* hooks, uint32_t length) {
  const std::string user(hooks ? hooks : "", length);
  const std::string_view source(shaders::material_wgsl, sizeof shaders::material_wgsl - 1);
  auto space = [](char c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r'; };
  auto word = [](char c) { return c == '_' || (c >= '0' && c <= '9') || ((c | 32) >= 'a' && (c | 32) <= 'z'); };
  auto defines = [&](std::string_view name) {
    for (size_t at = user.find("fn"); at != std::string::npos; at = user.find("fn", at + 2)) {
      if (at > 0 && word(user[at - 1])) continue;
      size_t i = at + 2;
      if (i >= user.size() || !space(user[i])) continue;
      while (i < user.size() && space(user[i])) ++i;
      if (user.compare(i, name.size(), name) != 0) continue;
      i += name.size();
      while (i < user.size() && space(user[i])) ++i;
      if (i < user.size() && user[i] == '(') return true;
    }
    return false;
  };
  std::string out;
  out.reserve(source.size() + user.size() + 1);
  constexpr std::string_view kHook = "//#hook ";
  constexpr std::string_view kEnd = "//#end";
  size_t pos = 0;
  while (pos < source.size()) {
    const size_t start = source.find(kHook, pos);
    if (start == std::string_view::npos) {
      out.append(source.substr(pos));
      break;
    }
    const size_t nameEnd = source.find('\n', start);
    const size_t end = source.find(kEnd, start);
    if (nameEnd == std::string_view::npos || end == std::string_view::npos) {
      out.append(source.substr(pos));
      break;
    }
    std::string_view name = source.substr(start + kHook.size(), nameEnd - start - kHook.size());
    while (!name.empty() && (name.back() == '\r' || name.back() == ' ')) name.remove_suffix(1);
    const size_t blockEnd = end + kEnd.size();
    out.append(source.substr(pos, start - pos));
    if (!defines(name)) out.append(source.substr(start, blockEnd - start));
    pos = blockEnd;
  }
  // The host reports compile errors relative to this marker.
  out.append("\n//#user\n");
  out.append(user);
  return out;
}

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
  shaders_.push_back({newId()});
  setup_.emit(Op::CreateShader, shaders_[0].gpuId, CommandStream::ptr(shaders::material_wgsl),
              sizeof shaders::material_wgsl - 1);
  skinShader_ = newId();
  setup_.emit(Op::CreateShader, skinShader_, CommandStream::ptr(shaders::skinning_wgsl),
              sizeof shaders::skinning_wgsl - 1);

  frameLayout_ = newId();
  setup_.emit(Op::CreateBindGroupLayout, frameLayout_, 3,
              0, ShaderStage::Vertex | ShaderStage::Fragment, BindingType::UniformBuffer,
              1, ShaderStage::Vertex, BindingType::ReadOnlyStorageBuffer,
              2, ShaderStage::Vertex | ShaderStage::Fragment, BindingType::ReadOnlyStorageBuffer);
  // Group 1: one texture per slot (bindings 0-8), then their samplers (9-17).
  materialLayout_ = newId();
  {
    uint32_t words[2 + VRM_TEXTURE_SLOTS * 2 * 3];
    uint32_t n = 0;
    words[n++] = materialLayout_;
    words[n++] = VRM_TEXTURE_SLOTS * 2;
    for (uint32_t i = 0; i < VRM_TEXTURE_SLOTS * 2; ++i) {
      words[n++] = i;
      words[n++] = ShaderStage::Vertex | ShaderStage::Fragment;
      words[n++] = i < VRM_TEXTURE_SLOTS ? BindingType::Texture2D : BindingType::FilteringSampler;
    }
    std::memcpy(setup_.begin(Op::CreateBindGroupLayout, n), words, n * sizeof(uint32_t));
  }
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

uint32_t World::pipelineFor(uint32_t shader, bool doubleSided, bool blend, bool depthWrite, bool outline) {
  const uint64_t key = uint64_t(shader) << 8 | (doubleSided ? 1u : 0u) | (blend ? 2u : 0u) | (depthWrite ? 4u : 0u) |
                       (outline ? 8u : 0u);
  for (const auto& [k, id] : pipelines_) {
    if (k == key) return id;
  }

  uint32_t flags = PipelineFlags::DepthTest;
  if (depthWrite) flags |= PipelineFlags::DepthWrite;
  if (blend) flags |= PipelineFlags::AlphaBlend;
  // The outline is the back faces of the pushed-out mesh (three-vrm: BackSide).
  const uint32_t cull = outline ? CullMode::Front : doubleSided ? CullMode::None : CullMode::Back;

  // Slot 0: skinned position + normal (written by the skin kernel).
  // Slot 1: texture coordinates (static).
  const uint32_t id = newId();
  out().emit(Op::CreatePipeline, id, shaders_[shader].gpuId, renderPipelineLayout_, Topology::TriangleList, cull,
             flags, outline ? kOutlineVariant : 0u, 24, 8, 3,
             0, 0, VertexFormat::Float32x3, 0,
             0, 1, VertexFormat::Float32x3, 12,
             1, 2, VertexFormat::Float32x2, 0);
  pipelines_.emplace_back(key, id);
  return id;
}

void World::assignPipelines(Material& material, const GpuMaterial& gpu) {
  material.pipeline = pipelineFor(material.shader, material.doubleSided, material.blend, material.depthWrite, false);
  const bool outline = gpu.flags[1] == VRM_SHADING_MTOON && gpu.flags[2] != VRM_OUTLINE_NONE && gpu.misc[0] > 0;
  material.outlinePipeline =
      outline ? pipelineFor(material.shader, false, material.blend, material.depthWrite, true) : 0;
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
  if (desc.alphaMode > VRM_ALPHA_BLEND || desc.shading > VRM_SHADING_STANDARD) return 0;
  if (desc.outlineMode > VRM_OUTLINE_SCREEN || desc.shader >= shaders_.size()) return 0;
  if (desc.shader && shaders_[desc.shader].gpuId == 0) return 0;
  auto validTexture = [this](uint32_t t) { return t <= textures_.size() && (t == 0 || textures_[t - 1].gpuId != 0); };
  auto validSampler = [this](uint32_t s) { return s <= samplers_.size() && (s == 0 || samplers_[s - 1].gpuId != 0); };
  if (!validTexture(desc.baseColorTexture) || !validSampler(desc.sampler)) return 0;
  for (uint32_t i = 1; i < VRM_TEXTURE_SLOTS; ++i) {
    if (!validTexture(desc.textures[i]) || !validSampler(desc.samplers[i])) return 0;
  }

  // Slot textures and transforms; slot 0 is the base colour texture.
  uint32_t textures[VRM_TEXTURE_SLOTS], samplers[VRM_TEXTURE_SLOTS];
  float uv[VRM_TEXTURE_SLOTS][6];
  static constexpr float kIdentity[6] = {1, 0, 0, 0, 1, 0};
  for (uint32_t i = 0; i < VRM_TEXTURE_SLOTS; ++i) {
    textures[i] = i == 0 ? desc.baseColorTexture : desc.textures[i];
    samplers[i] = i == 0 ? desc.sampler : desc.samplers[i];
    const float* t = i == 0 ? desc.uvTransform : desc.uvTransforms + i * 6;
    bool zero = true;
    for (int k = 0; k < 6; ++k) zero = zero && t[k] == 0.0f;
    std::memcpy(uv[i], zero && i != 0 ? kIdentity : t, sizeof uv[i]);
  }

  GpuMaterial gpu{};
  auto rgb = [](float* dst, const float* src, float w) { dst[0] = src[0], dst[1] = src[1], dst[2] = src[2], dst[3] = w; };
  std::memcpy(gpu.baseColor, desc.baseColor, sizeof gpu.baseColor);
  rgb(gpu.shadeColor, desc.shadeColor, desc.shadingShift);
  rgb(gpu.rimColor, desc.rimColor, desc.rimLightingMix);
  rgb(gpu.matcapColor, desc.matcapColor, desc.rimFresnelPower);
  rgb(gpu.emissive, desc.emissive, desc.emissiveStrength);
  rgb(gpu.outlineColor, desc.outlineColor, desc.outlineLightingMix);
  gpu.shading[0] = desc.shadingToony, gpu.shading[1] = desc.rimLift;
  gpu.shading[2] = desc.normalScale, gpu.shading[3] = desc.shadingShiftTextureScale;
  gpu.misc[0] = desc.outlineWidth, gpu.misc[1] = desc.alphaCutoff;
  gpu.misc[2] = desc.metallic, gpu.misc[3] = desc.roughness;
  rgb(gpu.uvAnimation, desc.uvAnimation, desc.giEqualization);
  gpu.flags[0] = desc.alphaMode;
  gpu.flags[1] = desc.shading;
  gpu.flags[2] = desc.outlineMode;
  for (uint32_t i = 0; i < VRM_TEXTURE_SLOTS; ++i) {
    if (textures[i]) gpu.flags[3] |= 1u << i;
    gpu.uv[i * 2][0] = uv[i][0], gpu.uv[i * 2][1] = uv[i][1], gpu.uv[i * 2][2] = uv[i][2];
    gpu.uv[i * 2 + 1][0] = uv[i][3], gpu.uv[i * 2 + 1][1] = uv[i][4], gpu.uv[i * 2 + 1][2] = uv[i][5];
  }
  if (desc.doubleSided) gpu.flags[3] |= kFlagDoubleSided;

  const bool blend = desc.alphaMode == VRM_ALPHA_BLEND;
  Material material;
  material.alive = true;
  material.shader = desc.shader;
  material.blend = blend;
  material.doubleSided = desc.doubleSided != 0;
  material.depthWrite = !blend || desc.depthWrite != 0;
  material.renderQueueOffset = desc.renderQueueOffset;
  assignPipelines(material, gpu);
  std::memcpy(material.initialColors[VRM_COLOR_BIND_COLOR], gpu.baseColor, 16);
  std::memcpy(material.initialColors[VRM_COLOR_BIND_EMISSION], gpu.emissive, 16);
  std::memcpy(material.initialColors[VRM_COLOR_BIND_SHADE], gpu.shadeColor, 16);
  std::memcpy(material.initialColors[VRM_COLOR_BIND_MATCAP], gpu.matcapColor, 16);
  std::memcpy(material.initialColors[VRM_COLOR_BIND_RIM], gpu.rimColor, 16);
  std::memcpy(material.initialColors[VRM_COLOR_BIND_OUTLINE], gpu.outlineColor, 16);
  std::memcpy(material.initialUv, uv, sizeof material.initialUv);

  material.bindGroup = newId();
  uint32_t* w = out().begin(Op::CreateBindGroup, 3 + VRM_TEXTURE_SLOTS * 2 * 5);
  *w++ = material.bindGroup;
  *w++ = materialLayout_;
  *w++ = VRM_TEXTURE_SLOTS * 2;
  for (uint32_t i = 0; i < VRM_TEXTURE_SLOTS; ++i) {
    *w++ = i, *w++ = BindingKind::Texture;
    *w++ = textures[i] ? textures_[textures[i] - 1].gpuId : whiteTexture_;
    *w++ = 0, *w++ = 0;
  }
  for (uint32_t i = 0; i < VRM_TEXTURE_SLOTS; ++i) {
    *w++ = VRM_TEXTURE_SLOTS + i, *w++ = BindingKind::Sampler;
    *w++ = samplers[i] ? samplers_[samplers[i] - 1].gpuId : defaultSampler_;
    *w++ = 0, *w++ = 0;
  }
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

uint32_t World::createShader(const char* hooks, uint32_t length) {
  if (length > (1u << 20)) return 0;
  const std::string source = composeShader(hooks, length);
  void* copy = stage(static_cast<uint32_t>(source.size()));
  if (!copy) return 0;
  std::memcpy(copy, source.data(), source.size());
  const uint32_t id = newId();
  out().emit(Op::CreateShader, id, CommandStream::ptr(copy), static_cast<uint32_t>(source.size()));
  shaders_.push_back({id});
  return static_cast<uint32_t>(shaders_.size() - 1);
}

bool World::setMaterialShader(uint32_t handle, uint32_t shader) {
  if (handle >= materials_.size() || !materials_[handle].alive) return false;
  if (shader >= shaders_.size() || shaders_[shader].gpuId == 0) return false;
  Material& material = materials_[handle];
  material.shader = shader;
  assignPipelines(material, gpuMaterials_[handle]);
  return true;
}

void World::setMaterialUser(uint32_t handle, const float* values) {
  if (handle >= materials_.size() || !materials_[handle].alive) return;
  std::memcpy(gpuMaterials_[handle].user, values, sizeof gpuMaterials_[handle].user);
  materialsDirty_ = true;
}

float* World::colorField(GpuMaterial& gpu, uint32_t type) {
  switch (type) {
    case VRM_COLOR_BIND_COLOR: return gpu.baseColor;
    case VRM_COLOR_BIND_EMISSION: return gpu.emissive;
    case VRM_COLOR_BIND_SHADE: return gpu.shadeColor;
    case VRM_COLOR_BIND_MATCAP: return gpu.matcapColor;
    case VRM_COLOR_BIND_RIM: return gpu.rimColor;
    default: return gpu.outlineColor;
  }
}

void World::setMaterialColor(uint32_t handle, uint32_t type, const float* rgba) {
  if (handle >= materials_.size() || !materials_[handle].alive || type > VRM_COLOR_BIND_OUTLINE) return;
  // Only the base colour has a meaningful alpha; the others pack a parameter there.
  const int n = type == VRM_COLOR_BIND_COLOR ? 4 : 3;
  std::memcpy(materials_[handle].initialColors[type], rgba, n * sizeof(float));
  std::memcpy(colorField(gpuMaterials_[handle], type), rgba, n * sizeof(float));
  materialsDirty_ = true;
}

void World::setLight(const float* direction, const float* color) {
  const float len = std::sqrt(direction[0] * direction[0] + direction[1] * direction[1] + direction[2] * direction[2]);
  if (!(len > 0) || !std::isfinite(len)) return;
  for (int i = 0; i < 3; ++i) lightDirection_[i] = direction[i] / len, lightColor_[i] = color[i];
}

void World::setAmbient(const float* color) { std::memcpy(ambient_, color, sizeof ambient_); }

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
  if (prim.firstPersonIndices.count) indices_.release(prim.firstPersonIndices);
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
  if (desc.firstPerson > VRM_FIRST_PERSON_AUTO) return 0;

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

  // First-person layers (three-vrm's VRMFirstPerson.setup).
  if (desc.firstPerson == VRM_FIRST_PERSON_FIRST_ONLY) prim.layers = kLayerFirst;
  if (desc.firstPerson == VRM_FIRST_PERSON_THIRD_ONLY) prim.layers = kLayerThird;
  const int32_t head = a->humanoid ? a->humanoid->boneNodes[5] : -1;
  auto underHead = [&](int32_t node) {
    for (; node >= 0; node = a->parents[node]) {
      if (node == head) return true;
    }
    return false;
  };
  if (desc.firstPerson == VRM_FIRST_PERSON_AUTO && head >= 0) {
    if (!desc.skin) {
      if (underHead(static_cast<int32_t>(desc.node))) prim.layers = kLayerThird;
    } else {
      // Drop every triangle with a vertex weighted to a joint at or below
      // the head; first person draws the rest.
      const Skin& skin = a->skins[desc.skin - 1];
      std::vector<uint8_t> erase(skin.jointNodes.size());
      bool any = false;
      for (size_t j = 0; j < erase.size(); ++j) {
        erase[j] = underHead(static_cast<int32_t>(skin.jointNodes[j])) ? 1 : 0;
        any = any || erase[j];
      }
      if (any) {
        auto erased = [&](uint32_t v) {
          for (int k = 0; k < 4; ++k) {
            const uint16_t joint = desc.joints[v * 4 + k];
            if (desc.weights[v * 4 + k] > 0 && joint < erase.size() && erase[joint]) return true;
          }
          return false;
        };
        std::vector<uint32_t> kept;
        kept.reserve(indexCount);
        for (uint32_t i = 0; i + 2 < indexCount; i += 3) {
          if (erased(indices[i]) || erased(indices[i + 1]) || erased(indices[i + 2])) continue;
          kept.insert(kept.end(), {indices[i], indices[i + 1], indices[i + 2]});
        }
        prim.headless = true;
        const uint32_t keptCount = static_cast<uint32_t>(kept.size());
        if (keptCount) {
          auto* staged = static_cast<uint32_t*>(stage(keptCount * 4));
          if (!staged || !allocate(indices_, {&indexBuffer_}, keptCount, prim.firstPersonIndices)) {
            releasePrimitive(prim);
            return 0;
          }
          std::memcpy(staged, kept.data(), keptCount * 4);
          out().emit(Op::WriteBuffer, indexBuffer_.id, prim.firstPersonIndices.start * 4, CommandStream::ptr(staged),
                     keptCount * 4);
        }
      }
    }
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

uint32_t World::lastOutlineCount() const {
  uint32_t n = 0;
  for (const DrawItem& d : drawList_) n += d.outline ? 1 : 0;
  return n;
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
  h->restHipsY = hipsPosition[1];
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

void World::applyHumanoid(Avatar& a, const float* pose) {
  Humanoid& h = *a.humanoid;
  // Same mapping as three-vrm's normalized rig: a normalized rotation is
  // expressed in a frame aligned with the parent's rest orientation, so
  //   local = parentRest^-1 * normalized * parentRest * restLocal.
  for (int b = 0; b < VRM_HUMAN_BONE_COUNT; ++b) {
    const int32_t node = h.boneNodes[b];
    if (node < 0) continue;
    const float* p = pose + b * 4;
    const math::Quat normalized = math::normalize({p[0], p[1], p[2], p[3]});
    const math::Quat& parent = h.parentWorldRest[b];
    const math::Quat local =
        math::mul(math::mul(math::mul(math::conjugate(parent), normalized), parent), h.restLocal[b]);
    float* trs = &a.trs[size_t(node) * 10];
    trs[3] = local.x, trs[4] = local.y, trs[5] = local.z, trs[6] = local.w;
  }
  // The normalized hips position is in avatar space; convert it into the
  // hips parent's (rest) space.
  math::transformPoint(h.hipsParentInverseRest, pose + VRM_HUMAN_BONE_COUNT * 4,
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
  a->expressionInput.push_back(0.0f);
  a->expressionAccum.push_back(0.0f);
  a->expressionAccumWeight.push_back(0.0f);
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
    float w = a.expressionInput[i];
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

  // Materials: initial value plus each expression's weighted delta. Texture
  // transform binds move the slots three-vrm moves for MToon (all but the
  // shading shift and matcap textures), each from its own initial transform.
  static constexpr uint32_t kUvBindSlots[] = {VRM_TEXTURE_BASE,         VRM_TEXTURE_NORMAL, VRM_TEXTURE_EMISSIVE,
                                              VRM_TEXTURE_SHADE,        VRM_TEXTURE_RIM,    VRM_TEXTURE_OUTLINE_WIDTH,
                                              VRM_TEXTURE_UV_ANIMATION_MASK};
  for (uint32_t m : a.boundMaterials) {
    if (!materials_[m].alive) continue;
    const Material& mat = materials_[m];
    float colors[6][4];
    std::memcpy(colors, mat.initialColors, sizeof colors);
    float uv[VRM_TEXTURE_SLOTS][6];
    std::memcpy(uv, mat.initialUv, sizeof uv);
    for (size_t i = 0; i < count; ++i) {
      const float w = a.expressionOutput[i];
      if (w == 0.0f) continue;
      for (const ColorBind& bind : a.expressions[i].colorBinds) {
        if (bind.material != m) continue;
        const float* initial = mat.initialColors[bind.type];
        const int n = bind.type == VRM_COLOR_BIND_COLOR ? 4 : 3;
        for (int c = 0; c < n; ++c) colors[bind.type][c] += (bind.value[c] - initial[c]) * w;
      }
      for (const UvBind& bind : a.expressions[i].uvBinds) {
        if (bind.material != m) continue;
        for (uint32_t slot : kUvBindSlots) {
          const float* initial = mat.initialUv[slot];
          uv[slot][0] += (bind.scale[0] - initial[0]) * w;
          uv[slot][4] += (bind.scale[1] - initial[4]) * w;
          uv[slot][2] += (bind.offset[0] - initial[2]) * w;
          uv[slot][5] += (bind.offset[1] - initial[5]) * w;
        }
      }
    }
    GpuMaterial& gpu = gpuMaterials_[m];
    for (uint32_t type = 0; type <= VRM_COLOR_BIND_OUTLINE; ++type) {
      float* field = colorField(gpu, type);
      const size_t bytes = (type == VRM_COLOR_BIND_COLOR ? 4 : 3) * sizeof(float);
      if (std::memcmp(field, colors[type], bytes) != 0) {
        std::memcpy(field, colors[type], bytes);
        materialsDirty_ = true;
      }
    }
    for (uint32_t slot : kUvBindSlots) {
      float* row0 = gpu.uv[slot * 2];
      float* row1 = gpu.uv[slot * 2 + 1];
      if (std::memcmp(row0, uv[slot], 12) != 0 || std::memcmp(row1, uv[slot] + 3, 12) != 0) {
        std::memcpy(row0, uv[slot], 12);
        std::memcpy(row1, uv[slot] + 3, 12);
        materialsDirty_ = true;
      }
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
// First person, constraints, look-at

bool World::setView(uint32_t handle, uint32_t view) {
  Avatar* a = avatar(handle);
  if (!a || view > VRM_VIEW_THIRD_PERSON) return false;
  a->view = view;
  return true;
}

uint32_t World::addConstraint(uint32_t handle, const vrm_constraint_desc& desc) {
  Avatar* a = avatar(handle);
  if (!a) return 0;
  if (!a->constraints) a->constraints = std::make_unique<ConstraintSystem>();
  return a->constraints->add(desc, rigNodes(*a));
}

float* World::constraintWeights(uint32_t handle) {
  Avatar* a = avatar(handle);
  return a && a->constraints ? a->constraints->weights() : nullptr;
}

void World::setConstraintsEnabled(uint32_t handle, bool enabled) {
  if (Avatar* a = avatar(handle)) a->constraintsEnabled = enabled;
}

bool World::setLookAt(uint32_t handle, const vrm_look_at_desc& desc) {
  Avatar* a = avatar(handle);
  if (!a || !a->humanoid || a->humanoid->boneNodes[5] < 0 || desc.type > VRM_LOOK_AT_EXPRESSION) return false;
  for (int i = 0; i < 4; ++i) {
    if (desc.expressions[i] > a->expressions.size()) return false;
  }
  for (int i = 0; i < 8; i += 2) {
    if (!std::isfinite(desc.rangeMaps[i]) || !std::isfinite(desc.rangeMaps[i + 1]) || desc.rangeMaps[i] <= 0) return false;
  }
  auto l = std::make_unique<LookAt>();
  l->type = desc.type;
  l->offset = math::load3(desc.offsetFromHeadBone);
  l->faceFront = math::load3(desc.faceFront);
  std::memcpy(l->rangeMaps, desc.rangeMaps, sizeof l->rangeMaps);
  std::memcpy(l->expressions, desc.expressions, sizeof l->expressions);
  // The head's rest orientation in avatar space (three-vrm takes it at load,
  // before the avatar is placed).
  const math::Mat4 identity = math::Mat4::identity();
  RigNodes nodes = rigNodes(*a);
  nodes.root = &identity;
  l->restHeadWorld = math::rotationOf(worldOf(nodes, a->humanoid->boneNodes[5]));
  std::memset(l->state, 0, sizeof l->state);
  a->lookAt = std::move(l);
  return true;
}

float* World::lookAtState(uint32_t handle) {
  Avatar* a = avatar(handle);
  return a && a->lookAt ? a->lookAt->state : nullptr;
}

void World::setLookAtEnabled(uint32_t handle, bool enabled) {
  Avatar* a = avatar(handle);
  if (a && a->lookAt) a->lookAt->enabled = enabled;
}

void World::applyLookAt(Avatar& a) {
  LookAt& l = *a.lookAt;
  const Humanoid& h = *a.humanoid;
  float yaw = a.lookInput[0], pitch = a.lookInput[1];
  if (l.state[5] != 0) lookAtYawPitch(l, worldOf(rigNodes(a), h.boneNodes[5]), l.state + 2, yaw, pitch);
  if (!std::isfinite(yaw) || !std::isfinite(pitch)) yaw = pitch = 0;
  l.state[6] = yaw;
  l.state[7] = pitch;
  if (l.type == VRM_LOOK_AT_BONE) {
    for (int eye = 0; eye < 2; ++eye) {
      const int b = 6 + eye;  // leftEye, rightEye
      const int32_t node = h.boneNodes[b];
      if (node < 0) continue;
      const math::Quat normalized = lookAtEyeRotation(l, yaw, pitch, eye == 0);
      const math::Quat& parent = h.parentWorldRest[b];
      const math::Quat local =
          math::mul(math::mul(math::mul(math::conjugate(parent), normalized), parent), h.restLocal[b]);
      float* trs = &a.trs[size_t(node) * 10];
      trs[3] = local.x, trs[4] = local.y, trs[5] = local.z, trs[6] = local.w;
    }
  } else {
    float weights[4];
    lookAtExpressionWeights(l, yaw, pitch, weights);
    for (int i = 0; i < 4; ++i) {
      if (l.expressions[i]) a.expressionInput[l.expressions[i] - 1] = weights[i];
    }
  }
}

// ---------------------------------------------------------------------------
// Animation

uint32_t World::addClip(const vrm_clip_desc& desc) {
  Clip clip;
  if (!buildClip(desc, clip)) return 0;
  clip.alive = true;
  for (size_t i = 0; i < clips_.size(); ++i) {
    if (!clips_[i].alive) {
      clips_[i] = std::move(clip);
      return static_cast<uint32_t>(i + 1);
    }
  }
  clips_.push_back(std::move(clip));
  return static_cast<uint32_t>(clips_.size());
}

void World::removeClip(uint32_t handle) {
  if (handle == 0 || handle > clips_.size() || !clips_[handle - 1].alive) return;
  clips_[handle - 1] = Clip{};
  // Actions playing it stop; their slots are freed.
  for (const auto& a : avatars_) {
    if (!a) continue;
    for (Action& action : a->actionSlots) {
      if (action.clip == handle) action = Action{};
    }
  }
}

float World::clipDuration(uint32_t handle) const {
  return handle && handle <= clips_.size() && clips_[handle - 1].alive ? clips_[handle - 1].duration : 0.0f;
}

uint32_t World::addAction(uint32_t handle, uint32_t clip, const uint32_t* expressionMap, uint32_t expressionMapCount) {
  Avatar* a = avatar(handle);
  if (!a || clip == 0 || clip > clips_.size() || !clips_[clip - 1].alive) return 0;
  if (expressionMapCount && !expressionMap) return 0;
  Action action;
  action.clip = clip;
  action.expressionMap.assign(clips_[clip - 1].expressionCount, 0);
  for (uint32_t i = 0; i < expressionMapCount && i < action.expressionMap.size(); ++i) {
    action.expressionMap[i] = expressionMap[i] <= a->expressions.size() ? expressionMap[i] : 0;
  }
  size_t slot = 0;
  while (slot < a->actionSlots.size() && a->actionSlots[slot].clip != 0) ++slot;
  if (slot == a->actionSlots.size()) {
    a->actionSlots.emplace_back();
    a->actionState.resize(a->actionSlots.size() * VRM_ACTION_FLOATS);
  }
  a->actionSlots[slot] = std::move(action);
  float* state = &a->actionState[slot * VRM_ACTION_FLOATS];
  state[0] = 0, state[1] = 1, state[2] = 1, state[3] = 1, state[4] = 1, state[5] = 0;
  return static_cast<uint32_t>(slot + 1);
}

void World::removeAction(uint32_t handle, uint32_t action) {
  Avatar* a = avatar(handle);
  if (!a || action == 0 || action > a->actionSlots.size()) return;
  a->actionSlots[action - 1] = Action{};
  std::memset(&a->actionState[(action - 1) * VRM_ACTION_FLOATS], 0, VRM_ACTION_FLOATS * sizeof(float));
}

float* World::actions(uint32_t handle) {
  Avatar* a = avatar(handle);
  return a && !a->actionState.empty() ? a->actionState.data() : nullptr;
}

namespace {

// three.js PropertyMixer.accumulate: the first contribution is copied, later
// ones are mixed in by their share of the total weight.
void accumulate(float* acc, float& total, const float* value, uint32_t width, float weight) {
  if (total == 0) {
    std::memcpy(acc, value, width * sizeof(float));
    total = weight;
    return;
  }
  total += weight;
  const float mix = weight / total;
  if (width == 4) {
    const math::Quat q = math::slerp({acc[0], acc[1], acc[2], acc[3]}, {value[0], value[1], value[2], value[3]}, mix);
    acc[0] = q.x, acc[1] = q.y, acc[2] = q.z, acc[3] = q.w;
  } else {
    for (uint32_t c = 0; c < width; ++c) acc[c] += (value[c] - acc[c]) * mix;
  }
}

// PropertyMixer.apply: a total weight below 1 blends towards the original
// value (here: what the host set).
void resolve(float* acc, float total, const float* original, uint32_t width) {
  if (total >= 1) return;
  const float t = 1 - total;
  if (width == 4) {
    const math::Quat q = math::slerp({acc[0], acc[1], acc[2], acc[3]},
                                     {original[0], original[1], original[2], original[3]}, t);
    acc[0] = q.x, acc[1] = q.y, acc[2] = q.z, acc[3] = q.w;
  } else {
    for (uint32_t c = 0; c < width; ++c) acc[c] += (original[c] - acc[c]) * t;
  }
}

}  // namespace

// Advances the avatar's actions and mixes them over the host's inputs.
// Returns the pose to apply; fills expressionInput and lookInput.
const float* World::animate(Avatar& a, float dt) {
  std::copy(a.expressionWeights.begin(), a.expressionWeights.end(), a.expressionInput.begin());
  if (a.lookAt) a.lookInput[0] = a.lookAt->state[0], a.lookInput[1] = a.lookAt->state[1];
  Humanoid* h = a.humanoid.get();
  const float* pose = h ? h->pose : nullptr;
  if (a.actionSlots.empty()) return pose;

  float bones[VRM_HUMAN_BONE_COUNT * 4];
  float boneWeight[VRM_HUMAN_BONE_COUNT] = {};
  float hips[3], hipsWeight = 0;
  float look[4], lookWeight = 0;
  std::fill(a.expressionAccumWeight.begin(), a.expressionAccumWeight.end(), 0.0f);
  bool any = false;
  for (size_t s = 0; s < a.actionSlots.size(); ++s) {
    const Action& action = a.actionSlots[s];
    if (action.clip == 0) continue;
    const Clip& clip = clips_[action.clip - 1];
    float* state = &a.actionState[s * VRM_ACTION_FLOATS];
    float time = state[0] + dt * state[1];
    if (!std::isfinite(time)) time = 0;
    if (state[3] != 0 && clip.duration > 0) {
      time -= std::floor(time / clip.duration) * clip.duration;
    } else {
      time = std::min(std::max(time, 0.0f), clip.duration);
    }
    state[0] = time;
    if (state[5] > 0 && std::isfinite(state[4])) {
      const float step = state[5] * dt;
      const float diff = state[4] - state[2];
      if (std::fabs(diff) <= step) {
        state[2] = state[4];
        state[5] = 0;
      } else {
        state[2] += diff > 0 ? step : -step;
      }
    }
    const float weight = state[2];
    if (!(weight > 0) || !std::isfinite(weight)) continue;
    any = true;
    const float hipsScale = h && clip.restHipsY > 0 ? h->restHipsY / clip.restHipsY : 1.0f;
    for (const Track& track : clip.tracks) {
      float value[4];
      const uint32_t c = track.channel;
      if (c < VRM_CHANNEL_HIPS_POSITION) {
        if (!h) continue;
        sampleTrack(track, time, value);
        accumulate(bones + c * 4, boneWeight[c], value, 4, weight);
      } else if (c == VRM_CHANNEL_HIPS_POSITION) {
        if (!h) continue;
        sampleTrack(track, time, value);
        for (int k = 0; k < 3; ++k) value[k] *= hipsScale;
        accumulate(hips, hipsWeight, value, 3, weight);
      } else if (c == VRM_CHANNEL_LOOK_AT) {
        if (!a.lookAt) continue;
        sampleTrack(track, time, value);
        accumulate(look, lookWeight, value, 4, weight);
      } else {
        const uint32_t target = action.expressionMap[c - VRM_CHANNEL_EXPRESSION];
        if (target == 0) continue;
        sampleTrack(track, time, value);
        accumulate(&a.expressionAccum[target - 1], a.expressionAccumWeight[target - 1], value, 1, weight);
      }
    }
  }
  if (!any) return pose;

  for (size_t i = 0; i < a.expressionInput.size(); ++i) {
    const float total = a.expressionAccumWeight[i];
    if (total <= 0) continue;
    resolve(&a.expressionAccum[i], total, &a.expressionWeights[i], 1);
    a.expressionInput[i] = a.expressionAccum[i];
  }
  if (lookWeight > 0) {
    constexpr float kRad = 3.14159265358979f / 180.0f;
    const math::Quat original = math::fromEulerYXZ(a.lookInput[1] * kRad, a.lookInput[0] * kRad, 0);
    const float o[4] = {original.x, original.y, original.z, original.w};
    resolve(look, lookWeight, o, 4);
    const math::Vec3 e = math::eulerYXZ(math::normalize({look[0], look[1], look[2], look[3]}));
    a.lookInput[0] = e.y / kRad;
    a.lookInput[1] = e.x / kRad;
  }
  if (!h) return pose;
  std::memcpy(h->posed, h->pose, sizeof h->posed);
  for (int b = 0; b < VRM_HUMAN_BONE_COUNT; ++b) {
    if (boneWeight[b] <= 0) continue;
    resolve(bones + b * 4, boneWeight[b], h->pose + b * 4, 4);
    std::memcpy(h->posed + b * 4, bones + b * 4, 4 * sizeof(float));
  }
  if (hipsWeight > 0) {
    float* out = h->posed + VRM_HUMAN_BONE_COUNT * 4;
    resolve(hips, hipsWeight, out, 3);
    std::memcpy(out, hips, 3 * sizeof(float));
  }
  return h->posed;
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
    for (const Primitive& prim : a->primitives) {
      const Range* indices = &prim.indices;
      if (a->view == VRM_VIEW_FIRST_PERSON) {
        if (!(prim.layers & kLayerFirst)) continue;
        if (prim.headless) indices = &prim.firstPersonIndices;
      } else if (a->view == VRM_VIEW_THIRD_PERSON && !(prim.layers & kLayerThird)) {
        continue;
      }
      if (indices->count == 0) continue;
      drawList_.push_back({a.get(), &prim, false, indices});
      // MToon outlines draw right after their surface (three-vrm adds them
      // as a second material group of the same mesh).
      if (materials_[prim.material].outlinePipeline) drawList_.push_back({a.get(), &prim, true, indices});
    }
  }

  // Opaque and masked first, grouped by pipeline then material to minimise
  // state changes; blended last, by render queue offset, then load order.
  auto pipelineOf = [this](const DrawItem& d) {
    const Material& m = materials_[d.primitive->material];
    return d.outline ? m.outlinePipeline : m.pipeline;
  };
  std::stable_sort(drawList_.begin(), drawList_.end(), [&](const DrawItem& a, const DrawItem& b) {
    const Material& ma = materials_[a.primitive->material];
    const Material& mb = materials_[b.primitive->material];
    if (ma.blend != mb.blend) return !ma.blend;
    if (ma.blend) return ma.renderQueueOffset < mb.renderQueueOffset;
    const uint32_t pa = pipelineOf(a), pb = pipelineOf(b);
    if (pa != pb) return pa < pb;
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
  FrameUniform& f = frameUniformData_;
  math::mul(proj.m, view.m, f.viewProj);
  std::memcpy(f.view, view.m, sizeof f.view);
  f.cameraPosition[0] = camera_[0], f.cameraPosition[1] = camera_[1], f.cameraPosition[2] = camera_[2];
  f.cameraPosition[3] = time_;
  for (int i = 0; i < 3; ++i) {
    f.lightDirection[i] = -lightDirection_[i];
    f.lightColor[i] = lightColor_[i];
    f.ambient[i] = ambient_[i];
  }
  f.lightDirection[3] = proj.m[5];

  // CPU side: pose -> node transforms -> expressions -> joint palette -> morphs.
  palette_.resize(size_t(paletteSlots_.highWater()) * 16);
  activeTargets_.clear();
  accumToClear_.clear();
  entryTotal_ = 0;
  for (const auto& a : avatars_) {
    if (!a) continue;
    const float* pose = animate(*a, dt);
    if (a->humanoid && a->humanoid->enabled) applyHumanoid(*a, pose);
    if (a->lookAt && a->lookAt->enabled) applyLookAt(*a);
    if (a->constraints && a->constraintsEnabled) a->constraints->update(rigNodes(*a));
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

  static_assert(sizeof(FrameUniform) == kFrameUniformBytes);
  cmds_.emit(Op::WriteBuffer, frameUniform_, 0, CommandStream::ptr(&frameUniformData_), kFrameUniformBytes);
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
      const uint32_t wanted = drawList_[i].outline ? mat.outlinePipeline : mat.pipeline;
      if (wanted != pipeline) {
        pipeline = wanted;
        cmds_.emit(Op::SetPipeline, pipeline);
      }
      if (prim.material != material) {
        material = prim.material;
        cmds_.emit(Op::SetBindGroup, 1, mat.bindGroup);
      }
      const Range& indices = *drawList_[i].indices;
      cmds_.emit(Op::DrawIndexed, indices.count, 1, indices.start, prim.vertices.start, i);
    }
  }
  cmds_.emit(Op::EndPass);
  inFrame_ = false;
}

}  // namespace vrmjs
