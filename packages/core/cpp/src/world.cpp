#include "world.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <string_view>

#include "generated/protocol.h"
#include "generated/shaders.h"

// Profiling builds keep the per-frame stages out of line, so CPU profiles
// attribute time to them; everything inside keeps release inlining.
#ifdef VRMJS_PROFILING
#define VRMJS_STAGE __attribute__((noinline))
#else
#define VRMJS_STAGE
#endif

namespace vrmjs {

using namespace protocol;

namespace {

constexpr uint32_t kFrameUniformBytes = 1616;
constexpr float kNoUv1 = 1e30f;            // ExtraVertex: no second UV set
constexpr uint32_t kExtraStubBytes = 64;   // the extras buffer while nothing uses it
constexpr uint32_t kCellTriangles = 2048;  // most triangles in a mesh cell
constexpr uint32_t kCellBridge = 768;      // culled indices drawn anyway to join two visible runs
constexpr uint32_t kTexCoordShift = 20;    // GpuMaterial flags: bit per slot sampled with the second UV set
constexpr uint32_t kParamsBytes = 16;
constexpr uint32_t kNone = 0xffffffffu;
constexpr uint32_t kNoMorph = 0xffffffffu;
constexpr uint32_t kWorkgroupSize = 64;
constexpr uint32_t kMaxWorkgroupsPerDimension = 65535;
const uint32_t kWhitePixel = 0xffffffffu;
const char kMorphEntry[] = "morph";
const char kSkinEntry[] = "skin";
const char kPaletteEntry[] = "computePalette";
constexpr uint32_t kFlagDoubleSided = 0x10000u;
constexpr uint32_t kOutlineVariant = 1;
constexpr float kShadowFitMargin = 0.05f;  // metres around the fitted casters
constexpr float kShadowFitStep = 0.25f;    // the fitted extent grows in these steps
constexpr float kMaxBankedStep = 0.25f;    // spring LOD: longer banked steps settle instead


constexpr float kMorphEpsilon = 1e-7f;   // smaller deltas are dropped at load
constexpr float kWeightEpsilon = 1e-6f;  // smaller weights are not applied

// Splits `invocations` over a 2D grid of 64-wide workgroups (see ROW in skinning.wgsl).
void dispatchFor(CommandStream& out, uint32_t invocations) {
  const uint32_t groups = (invocations + kWorkgroupSize - 1) / kWorkgroupSize;
  const uint32_t x = std::min(groups, kMaxWorkgroupsPerDimension);
  const uint32_t y = (groups + kMaxWorkgroupsPerDimension - 1) / kMaxWorkgroupsPerDimension;
  out.emit(Op::Dispatch, x, y, 1);
}

// Orders a triangle list into spatially compact cells of at most
// kCellTriangles (median splits along the longest axis of the centroids),
// so the parts of a large static mesh can be culled separately.
void buildCells(const float* positions, uint32_t* indices, uint32_t indexCount, std::vector<MeshCell>& cells) {
  const uint32_t triangles = indexCount / 3;
  if (triangles == 0) return;
  std::vector<float> centroids(size_t(triangles) * 3);
  std::vector<uint32_t> order(triangles);
  for (uint32_t t = 0; t < triangles; ++t) {
    order[t] = t;
    for (int k = 0; k < 3; ++k) {
      centroids[size_t(t) * 3 + k] = (positions[size_t(indices[t * 3]) * 3 + k] + positions[size_t(indices[t * 3 + 1]) * 3 + k] +
                                      positions[size_t(indices[t * 3 + 2]) * 3 + k]) / 3.0f;
    }
  }
  std::vector<std::pair<uint32_t, uint32_t>> stack{{0u, triangles}}, leaves;
  while (!stack.empty()) {
    const auto [begin, end] = stack.back();
    stack.pop_back();
    if (end - begin <= kCellTriangles) {
      leaves.emplace_back(begin, end);
      continue;
    }
    float lo[3] = {INFINITY, INFINITY, INFINITY}, hi[3] = {-INFINITY, -INFINITY, -INFINITY};
    for (uint32_t i = begin; i < end; ++i) {
      for (int k = 0; k < 3; ++k) {
        const float c = centroids[size_t(order[i]) * 3 + k];
        lo[k] = std::min(lo[k], c), hi[k] = std::max(hi[k], c);
      }
    }
    int axis = 0;
    for (int k = 1; k < 3; ++k) {
      if (hi[k] - lo[k] > hi[axis] - lo[axis]) axis = k;
    }
    const uint32_t mid = begin + (end - begin) / 2;
    std::nth_element(order.begin() + begin, order.begin() + mid, order.begin() + end, [&](uint32_t x, uint32_t y) {
      return centroids[size_t(x) * 3 + axis] < centroids[size_t(y) * 3 + axis];
    });
    stack.emplace_back(mid, end);
    stack.emplace_back(begin, mid);
  }
  std::vector<uint32_t> sorted(size_t(triangles) * 3);
  cells.reserve(leaves.size());
  for (const auto& [begin, end] : leaves) {
    // Within a cell the triangles keep the order the file had them in: the
    // split leaves them shuffled, and neighbours drawn together reuse the
    // vertices the GPU has just shaded.
    std::sort(order.begin() + begin, order.begin() + end);
    float lo[3] = {INFINITY, INFINITY, INFINITY}, hi[3] = {-INFINITY, -INFINITY, -INFINITY};
    for (uint32_t i = begin; i < end; ++i) {
      for (int c = 0; c < 3; ++c) {
        const uint32_t index = indices[order[i] * 3 + c];
        sorted[size_t(i) * 3 + c] = index;
        for (int k = 0; k < 3; ++k) {
          const float p = positions[size_t(index) * 3 + k];
          lo[k] = std::min(lo[k], p), hi[k] = std::max(hi[k], p);
        }
      }
    }
    MeshCell cell{begin * 3, (end - begin) * 3, {}, 0};
    float diagonal = 0;
    for (int k = 0; k < 3; ++k) {
      cell.center[k] = (lo[k] + hi[k]) * 0.5f;
      diagonal += (hi[k] - lo[k]) * (hi[k] - lo[k]);
    }
    cell.radius = 0.5f * std::sqrt(diagonal);
    if (!std::isfinite(cell.radius)) cell.radius = INFINITY;  // never culled
    cells.push_back(cell);
  }
  std::memcpy(indices, sorted.data(), sorted.size() * 4);
}

// A 128-bit content hash (two independent 64-bit lanes) for sharing meshes.
struct Hasher {
  uint64_t a = 0x243F6A8885A308D3ull;
  uint64_t b = 0x13198A2E03707344ull;
  static uint64_t rotl(uint64_t x, int r) { return (x << r) | (x >> (64 - r)); }
  void word(uint64_t w) {
    a = rotl(a ^ w, 29) * 0x9E3779B97F4A7C15ull;
    b = rotl(b + w * 0xC2B2AE3D27D4EB4Full, 31) * 0x165667B19E3779F9ull;
  }
  void u32(uint32_t v) { word(v); }
  void bytes(const void* data, size_t size) {
    const auto* p = static_cast<const uint8_t*>(data);
    word(size);
    size_t i = 0;
    for (; i + 8 <= size; i += 8) {
      uint64_t w;
      std::memcpy(&w, p + i, 8);
      word(w);
    }
    if (i < size) {
      uint64_t w = 0;
      std::memcpy(&w, p + i, size - i);
      word(w);
    }
  }
};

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

World::World(uint32_t flags) : compute_((flags & VRM_WORLD_NO_COMPUTE) == 0) {
  // Without compute, source vertices are the feedback pass's vertex attributes.
  sourceBuffer_.usage = compute_ ? BufferUsage::Storage | BufferUsage::CopySrc : BufferUsage::Vertex | BufferUsage::CopySrc;
  skinnedBuffer_.usage = compute_ ? BufferUsage::Storage : BufferUsage::Storage | BufferUsage::Vertex;
  indexBuffer_.usage = BufferUsage::Index | BufferUsage::CopySrc;
  accumBuffer_.usage = BufferUsage::Storage;
  entryBuffer_.usage = BufferUsage::Storage | BufferUsage::CopySrc;
  paletteBuffer_.usage = BufferUsage::Storage;
  jointWorldBuffer_.usage = BufferUsage::Storage;
  inverseBindBuffer_.usage = BufferUsage::Storage | BufferUsage::CopySrc;
  drawBuffer_.usage = BufferUsage::Storage;
  materialBuffer_.usage = BufferUsage::Storage;
  activeBuffer_.usage = BufferUsage::Storage;
  chunkBuffer_.usage = BufferUsage::Storage;
  morphFlagBuffer_.usage = BufferUsage::Storage;
  // Without compute the extras are vertex attributes of every draw, so the buffer is always full size.
  extraBuffer_.usage = compute_ ? BufferUsage::Storage | BufferUsage::CopySrc
                                : BufferUsage::Storage | BufferUsage::Vertex | BufferUsage::CopySrc;
  extrasUsed_ = !compute_;
  setLight(lightDirection_, lightColor_);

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

  frameLayout_ = newId();
  setup_.emit(Op::CreateBindGroupLayout, frameLayout_, 5,
              0, ShaderStage::Vertex | ShaderStage::Fragment, BindingType::UniformBuffer,
              1, ShaderStage::Vertex, BindingType::ReadOnlyStorageBuffer,
              2, ShaderStage::Vertex | ShaderStage::Fragment, BindingType::ReadOnlyStorageBuffer,
              3, ShaderStage::Vertex, BindingType::ReadOnlyStorageBuffer,
              4, ShaderStage::Vertex, BindingType::ReadOnlyStorageBuffer);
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
      words[n++] = i < VRM_TEXTURE_SLOTS ? BindingType::Texture2DArray : BindingType::FilteringSampler;
    }
    std::memcpy(setup_.begin(Op::CreateBindGroupLayout, n), words, n * sizeof(uint32_t));
  }
  // Group 2: the shadow map, read by the main pass only (the depth pass
  // renders into it), and the environment map.
  shadowLayout_ = newId();
  setup_.emit(Op::CreateBindGroupLayout, shadowLayout_, 4,
              0, ShaderStage::Fragment, BindingType::DepthTexture2D,
              1, ShaderStage::Fragment, BindingType::ComparisonSampler,
              2, ShaderStage::Fragment, BindingType::Texture2D,
              3, ShaderStage::Fragment, BindingType::FilteringSampler);
  renderPipelineLayout_ = newId();
  setup_.emit(Op::CreatePipelineLayout, renderPipelineLayout_, 3, frameLayout_, materialLayout_, shadowLayout_);
  shadowPipelineLayout_ = newId();
  setup_.emit(Op::CreatePipelineLayout, shadowPipelineLayout_, 2, frameLayout_, materialLayout_);
  skyShader_ = newId();
  setup_.emit(Op::CreateShader, skyShader_, CommandStream::ptr(shaders::sky_wgsl), sizeof shaders::sky_wgsl - 1);
  skyPipelineLayout_ = newId();
  setup_.emit(Op::CreatePipelineLayout, skyPipelineLayout_, 2, frameLayout_, shadowLayout_);
  skyPipeline_ = newId();
  setup_.emit(Op::CreatePipeline, skyPipeline_, skyShader_, skyPipelineLayout_, Topology::TriangleList, CullMode::None,
              0u, 0u, 0u, 0u, 0u);
  // three.js PCFShadowMap: linear filtering of less-equal comparisons.
  shadowSampler_ = newId();
  setup_.emit(Op::CreateSampler, shadowSampler_, FilterMode::Linear, FilterMode::Linear, FilterMode::Nearest,
              AddressMode::ClampToEdge, AddressMode::ClampToEdge, CompareFunction::LessEqual);
  shadow_.mapSize = 1024;
  shadow_.bias = -0.0005f;
  shadow_.radius = 1.0f;
  shadow_.intensity = 1.0f;
  shadow_.fit = 1;
  whiteTexture2D_ = newId();
  setup_.emit(Op::CreateTexture, whiteTexture2D_, 0, CommandStream::ptr(&kWhitePixel), 1, 1, TextureFormat::Rgba8UnormSrgb, 0);
  // Equirectangular: wraps around, clamps at the poles.
  envSampler_ = newId();
  setup_.emit(Op::CreateSampler, envSampler_, FilterMode::Linear, FilterMode::Linear, FilterMode::Linear,
              AddressMode::Repeat, AddressMode::ClampToEdge, CompareFunction::None);
  backdropSampler_ = newId();
  setup_.emit(Op::CreateSampler, backdropSampler_, FilterMode::Linear, FilterMode::Linear, FilterMode::Nearest,
              AddressMode::ClampToEdge, AddressMode::ClampToEdge, CompareFunction::None);
  ensureShadowMap();

  if (compute_) createComputePipelines();
  else createFeedbackPipeline();

  frameUniform_ = newId();
  setup_.emit(Op::CreateBuffer, frameUniform_, BufferUsage::Uniform, kFrameUniformBytes, 0);
  paramsUniform_ = newId();
  setup_.emit(Op::CreateBuffer, paramsUniform_, BufferUsage::Uniform, kParamsBytes, 0);

  // Arenas and per-frame buffers start small and grow on demand.
  growArena(sourceVertices_, {&sourceBuffer_}, 4096);
  if (!extrasUsed_) {
    extraBuffer_.id = newId();
    setup_.emit(Op::CreateBuffer, extraBuffer_.id, extraBuffer_.usage, kExtraStubBytes, 0);
  }
  growArena(outputVertices_, outputBuffers(), 4096);
  growArena(indices_, {&indexBuffer_}, 16384);
  growArena(accum_, {&accumBuffer_}, 1024);
  growArena(entries_, {&entryBuffer_}, 1024);
  growArena(paletteSlots_, {&paletteBuffer_, &jointWorldBuffer_, &inverseBindBuffer_}, 256);
  ensureCapacity(drawBuffer_, drawCapacity_, 64 * sizeof(GpuDraw));
  ensureCapacity(materialBuffer_, materialCapacity_, 16 * sizeof(GpuMaterial));
  ensureCapacity(activeBuffer_, activeCapacity_, 64 * sizeof(GpuActiveTarget));
  ensureCapacity(chunkBuffer_, chunkCapacity_, 64 * sizeof(GpuChunk));
  ensureCapacity(morphFlagBuffer_, morphFlagCapacity_, 64 * 4);

  {
    whiteTexture_ = newId();
    setup_.emit(Op::CreateTextureArray, whiteTexture_, 1, 1, 1, TextureFormat::Rgba8UnormSrgb, 1);
    setup_.emit(Op::CopyTextureToLayer, whiteTexture2D_, whiteTexture_, 0);
  }
  defaultSampler_ = newId();
  setup_.emit(Op::CreateSampler, defaultSampler_, FilterMode::Linear, FilterMode::Linear, FilterMode::Linear,
              AddressMode::Repeat, AddressMode::Repeat, CompareFunction::None);
}

void World::createComputePipelines() {
  skinShader_ = newId();
  setup_.emit(Op::CreateShader, skinShader_, CommandStream::ptr(shaders::skinning_wgsl),
              sizeof shaders::skinning_wgsl - 1);
  computeLayout_ = newId();
  setup_.emit(Op::CreateBindGroupLayout, computeLayout_, 9,
              0, ShaderStage::Compute, BindingType::UniformBuffer,
              1, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer,
              2, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer,
              3, ShaderStage::Compute, BindingType::StorageBuffer,
              4, ShaderStage::Compute, BindingType::StorageBuffer,
              5, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer,
              6, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer,
              7, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer,
              8, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer);
  computePipelineLayout_ = newId();
  setup_.emit(Op::CreatePipelineLayout, computePipelineLayout_, 1, computeLayout_);
  morphPipeline_ = newId();
  setup_.emit(Op::CreateComputePipeline, morphPipeline_, skinShader_, computePipelineLayout_,
              CommandStream::ptr(kMorphEntry), sizeof kMorphEntry - 1);
  skinPipeline_ = newId();
  setup_.emit(Op::CreateComputePipeline, skinPipeline_, skinShader_, computePipelineLayout_,
              CommandStream::ptr(kSkinEntry), sizeof kSkinEntry - 1);
  // The palette kernel has its own bind group: it writes the palette the
  // skin kernel reads, and the skin group has no storage slot to spare.
  paletteShader_ = newId();
  setup_.emit(Op::CreateShader, paletteShader_, CommandStream::ptr(shaders::palette_wgsl),
              sizeof shaders::palette_wgsl - 1);
  paletteLayout_ = newId();
  setup_.emit(Op::CreateBindGroupLayout, paletteLayout_, 4,
              0, ShaderStage::Compute, BindingType::UniformBuffer,
              1, ShaderStage::Compute, BindingType::StorageBuffer,
              2, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer,
              3, ShaderStage::Compute, BindingType::ReadOnlyStorageBuffer);
  palettePipelineLayout_ = newId();
  setup_.emit(Op::CreatePipelineLayout, palettePipelineLayout_, 1, paletteLayout_);
  palettePipeline_ = newId();
  setup_.emit(Op::CreateComputePipeline, palettePipeline_, paletteShader_, palettePipelineLayout_,
              CommandStream::ptr(kPaletteEntry), sizeof kPaletteEntry - 1);
}

// Without compute shaders: one vertex shader skins a primitive instance per
// draw, its outputs captured into the skinned buffer (skin_feedback.wgsl).
// Source vertices are the attributes; the palette, morph sums, chunk records
// and morph flags are storage buffers.
void World::createFeedbackPipeline() {
  feedbackShader_ = newId();
  setup_.emit(Op::CreateShader, feedbackShader_, CommandStream::ptr(shaders::skin_feedback_wgsl),
              sizeof shaders::skin_feedback_wgsl - 1);
  feedbackLayout_ = newId();
  setup_.emit(Op::CreateBindGroupLayout, feedbackLayout_, 4,
              0, ShaderStage::Vertex, BindingType::ReadOnlyStorageBuffer,
              1, ShaderStage::Vertex, BindingType::ReadOnlyStorageBuffer,
              2, ShaderStage::Vertex, BindingType::ReadOnlyStorageBuffer,
              3, ShaderStage::Vertex, BindingType::ReadOnlyStorageBuffer);
  const uint32_t layout = newId();
  setup_.emit(Op::CreatePipelineLayout, layout, 1, feedbackLayout_);
  feedbackPipeline_ = newId();
  static_assert(sizeof(SourceVertex) == 48);
  setup_.emit(Op::CreatePipeline, feedbackPipeline_, feedbackShader_, layout, Topology::PointList, CullMode::None,
              PipelineFlags::Feedback, 0u, uint32_t(sizeof(SourceVertex)), 0u, 4u,
              0u, 0u, VertexFormat::Float32x4, 0u,
              0u, 1u, VertexFormat::Float32x4, 16u,
              0u, 2u, VertexFormat::Uint16x4, 32u,
              0u, 3u, VertexFormat::Unorm16x4, 40u);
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
  if (paletteBindGroup_) cmds_.emit(Op::Destroy, ResourceKind::BindGroup, paletteBindGroup_);
  if (feedbackBindGroup_) cmds_.emit(Op::Destroy, ResourceKind::BindGroup, feedbackBindGroup_);
  frameBindGroup_ = newId();
  cmds_.emit(Op::CreateBindGroup, frameBindGroup_, frameLayout_, 5,
             0, BindingKind::Buffer, frameUniform_, 0, kFrameUniformBytes,
             1, BindingKind::Buffer, drawBuffer_.id, 0, drawCapacity_,
             2, BindingKind::Buffer, materialBuffer_.id, 0, materialCapacity_,
             3, BindingKind::Buffer, skinnedBuffer_.id, 0, outputVertices_.capacity() * skinnedBuffer_.elementBytes,
             4, BindingKind::Buffer, extraBuffer_.id, 0,
             extrasUsed_ ? outputVertices_.capacity() * extraBuffer_.elementBytes : kExtraStubBytes);
  if (!compute_) {
    feedbackBindGroup_ = newId();
    cmds_.emit(Op::CreateBindGroup, feedbackBindGroup_, feedbackLayout_, 4,
               0, BindingKind::Buffer, paletteBuffer_.id, 0, paletteSlots_.capacity() * paletteBuffer_.elementBytes,
               1, BindingKind::Buffer, accumBuffer_.id, 0, accum_.capacity() * accumBuffer_.elementBytes,
               2, BindingKind::Buffer, chunkBuffer_.id, 0, chunkCapacity_,
               3, BindingKind::Buffer, morphFlagBuffer_.id, 0, morphFlagCapacity_);
    computeBindGroup_ = paletteBindGroup_ = 0;
    bindGroupsDirty_ = false;
    return;
  }
  const uint32_t paletteSlots = paletteSlots_.capacity();
  paletteBindGroup_ = newId();
  cmds_.emit(Op::CreateBindGroup, paletteBindGroup_, paletteLayout_, 4,
             0, BindingKind::Buffer, paramsUniform_, 0, kParamsBytes,
             1, BindingKind::Buffer, paletteBuffer_.id, 0, paletteSlots * paletteBuffer_.elementBytes,
             2, BindingKind::Buffer, jointWorldBuffer_.id, 0, paletteSlots * jointWorldBuffer_.elementBytes,
             3, BindingKind::Buffer, inverseBindBuffer_.id, 0, paletteSlots * inverseBindBuffer_.elementBytes);
  computeBindGroup_ = newId();
  cmds_.emit(Op::CreateBindGroup, computeBindGroup_, computeLayout_, 9,
             0, BindingKind::Buffer, paramsUniform_, 0, kParamsBytes,
             1, BindingKind::Buffer, paletteBuffer_.id, 0, paletteSlots_.capacity() * paletteBuffer_.elementBytes,
             2, BindingKind::Buffer, sourceBuffer_.id, 0, sourceVertices_.capacity() * sourceBuffer_.elementBytes,
             3, BindingKind::Buffer, accumBuffer_.id, 0, accum_.capacity() * accumBuffer_.elementBytes,
             4, BindingKind::Buffer, skinnedBuffer_.id, 0, outputVertices_.capacity() * skinnedBuffer_.elementBytes,
             5, BindingKind::Buffer, entryBuffer_.id, 0, entries_.capacity() * entryBuffer_.elementBytes,
             6, BindingKind::Buffer, activeBuffer_.id, 0, activeCapacity_,
             7, BindingKind::Buffer, chunkBuffer_.id, 0, chunkCapacity_,
             8, BindingKind::Buffer, morphFlagBuffer_.id, 0, morphFlagCapacity_);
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

  const uint32_t id = newId();
  if (compute_) {
    // No vertex buffers: the shader pulls skinned vertices from storage.
    out().emit(Op::CreatePipeline, id, shaders_[shader].gpuId, renderPipelineLayout_, Topology::TriangleList, cull,
               flags, outline ? kOutlineVariant : 0u, 0u, 0u, 0u);
  } else {
    emitVertexInputPipeline(id, shaders_[shader].gpuId, renderPipelineLayout_, cull, flags, outline ? kOutlineVariant : 0u, true);
  }
  pipelines_.emplace_back(key, id);
  return id;
}

// Without compute, draws read the skinned vertex (see skinning.wgsl for the
// layout) as attributes of vertex buffer 0, the feedback passes' output.
// The main pass also reads the extras (second UV set, colour) from buffer 1.
void World::emitVertexInputPipeline(uint32_t id, uint32_t shader, uint32_t layout, uint32_t cull, uint32_t flags,
                                    uint32_t variant, bool extras) {
  if (extras) {
    out().emit(Op::CreatePipeline, id, shader, layout, Topology::TriangleList, cull,
               flags | PipelineFlags::VertexInput, variant, skinnedBuffer_.elementBytes, extraBuffer_.elementBytes, 5u,
               0u, 0u, VertexFormat::Float32x4, 0u,
               0u, 1u, VertexFormat::Float32x3, 16u,
               0u, 2u, VertexFormat::Uint32, 28u,
               1u, 3u, VertexFormat::Float32x2, 0u,
               1u, 4u, VertexFormat::Unorm16x4, 8u);
    return;
  }
  out().emit(Op::CreatePipeline, id, shader, layout, Topology::TriangleList, cull,
             flags | PipelineFlags::VertexInput, variant, skinnedBuffer_.elementBytes, 0u, 3u,
             0u, 0u, VertexFormat::Float32x4, 0u,
             0u, 1u, VertexFormat::Float32x3, 16u,
             0u, 2u, VertexFormat::Uint32, 28u);
}

uint32_t World::shadowPipelineFor(uint32_t shader, uint32_t cull, bool alphaTest) {
  const uint64_t key = uint64_t(shader) << 8 | 0x10u | (cull << 5) | (alphaTest ? 0x80u : 0u);
  for (const auto& [k, id] : pipelines_) {
    if (k == key) return id;
  }
  uint32_t flags = PipelineFlags::DepthTest | PipelineFlags::DepthWrite | PipelineFlags::ShadowCaster;
  if (alphaTest) flags |= PipelineFlags::ShadowAlphaTest;
  const uint32_t id = newId();
  if (compute_) {
    out().emit(Op::CreatePipeline, id, shaders_[shader].gpuId, shadowPipelineLayout_, Topology::TriangleList, cull,
               flags, 0u, 0u, 0u, 0u);
  } else {
    emitVertexInputPipeline(id, shaders_[shader].gpuId, shadowPipelineLayout_, cull, flags, 0u, false);
  }
  pipelines_.emplace_back(key, id);
  return id;
}

void World::assignPipelines(Material& material, const GpuMaterial& gpu) {
  material.pipeline = pipelineFor(material.shader, material.doubleSided, material.blend, material.depthWrite, false);
  const bool outline = gpu.flags[1] == VRM_SHADING_MTOON && gpu.flags[2] != VRM_OUTLINE_NONE && gpu.misc[0] > 0;
  material.outlinePipeline =
      outline ? pipelineFor(material.shader, false, material.blend, material.depthWrite, true) : 0;
  // three.js renders casters with the opposite side (front-sided meshes
  // write their back faces). An outline group is a back-sided material, so
  // it adds the front faces: both together cull nothing. Every material
  // casts, blended ones too; masked ones cut out with the base texture's
  // alpha (MeshDepthMaterial with map and alphaTest).
  const uint32_t cull = material.doubleSided || outline ? CullMode::None : CullMode::Front;
  material.shadowPipeline = shadowPipelineFor(material.shader, cull, gpu.flags[0] == VRM_ALPHA_MASK);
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
  const bool floats = format == TextureFormat::Rgba16Float;
  if (format != TextureFormat::Rgba8Unorm && format != TextureFormat::Rgba8UnormSrgb && !floats) return 0;
  // Half floats: the host's own image, with its mip chain.
  if (floats && (imageSlot == 0 || !(flags & TextureFlags::HasMips))) return 0;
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
  Texture texture;
  texture.alive = true;
  texture.gpuId = id;
  texture.width = width, texture.height = height, texture.format = format;
  // As the backend: a full chain when asked for and larger than one texel.
  const uint32_t largest = std::max(width, height);
  texture.mips = (flags & (TextureFlags::GenerateMips | TextureFlags::HasMips)) && largest > 1 ? 32 - __builtin_clz(largest) : 1;
  texture.standalone = floats;  // never packed into a material array
  uint32_t handle;
  if (!freeTextures_.empty()) {
    handle = freeTextures_.back();
    freeTextures_.pop_back();
    textures_[handle - 1] = texture;
  } else {
    textures_.push_back(texture);
    handle = static_cast<uint32_t>(textures_.size());
  }
  if (!floats) pendingTextures_.push_back(handle);
  return handle;
}

void World::removeTexture(uint32_t handle) {
  if (handle == 0 || handle > textures_.size() || !textures_[handle - 1].alive) return;
  Texture& t = textures_[handle - 1];
  if (handle == environment_.texture || handle == backdropTexture_) {
    if (handle == environment_.texture) environment_.texture = 0;
    if (handle == backdropTexture_) backdropTexture_ = 0;
    bindShadowGroup();
  }
  if (t.array == 0) {
    out().emit(Op::Destroy, ResourceKind::Texture, t.gpuId);
    const auto pending = std::find(pendingTextures_.begin(), pendingTextures_.end(), handle);
    if (pending != pendingTextures_.end()) pendingTextures_.erase(pending);
  } else {
    TextureArray& array = textureArrays_[t.array - 1];
    array.used[t.layer] = 0;
    if (--array.usedCount == 0) {
      out().emit(Op::Destroy, ResourceKind::Texture, array.gpuId);
      array.gpuId = 0;
    }
  }
  t = Texture{};
  freeTextures_.push_back(handle);
}

uint32_t World::textureArrayCount() const {
  uint32_t n = 0;
  for (const TextureArray& array : textureArrays_) n += array.gpuId ? 1 : 0;
  return n;
}

// Moves the textures added since the last frame into texture arrays: first
// into free layers of live arrays of the same size, format and mip count,
// then into new arrays sized exactly for the rest. A model's textures are
// added together, so each of its size classes becomes one array and its
// materials can share bind groups (and draws).
void World::packTextures() {
  if (pendingTextures_.empty()) return;
  auto sameClass = [](const Texture& t, const TextureArray& a) {
    return a.width == t.width && a.height == t.height && a.format == t.format && a.mips == t.mips;
  };
  auto place = [&](uint32_t handle, uint32_t arrayIndex, uint32_t layer) {
    Texture& t = textures_[handle - 1];
    TextureArray& array = textureArrays_[arrayIndex];
    array.used[layer] = 1;
    ++array.usedCount;
    cmds_.emit(Op::CopyTextureToLayer, t.gpuId, array.gpuId, layer);
    cmds_.emit(Op::Destroy, ResourceKind::Texture, t.gpuId);
    t.gpuId = 0;
    t.array = arrayIndex + 1;
    t.layer = layer;
  };
  std::vector<uint32_t> rest;
  for (uint32_t handle : pendingTextures_) {
    const Texture& t = textures_[handle - 1];
    bool placed = false;
    for (uint32_t a = 0; a < textureArrays_.size() && !placed; ++a) {
      TextureArray& array = textureArrays_[a];
      if (!array.gpuId || !sameClass(t, array) || array.usedCount == array.used.size()) continue;
      const auto free = std::find(array.used.begin(), array.used.end(), 0);
      place(handle, a, static_cast<uint32_t>(free - array.used.begin()));
      placed = true;
    }
    if (!placed) rest.push_back(handle);
  }
  while (!rest.empty()) {
    const Texture first = textures_[rest.front() - 1];
    std::vector<uint32_t> members, others;
    for (uint32_t handle : rest) {
      const Texture& t = textures_[handle - 1];
      const bool same = t.width == first.width && t.height == first.height && t.format == first.format &&
                        t.mips == first.mips;
      (same ? members : others).push_back(handle);
    }
    TextureArray array;
    array.gpuId = newId();
    array.width = first.width, array.height = first.height, array.format = first.format, array.mips = first.mips;
    array.used.assign(members.size(), 0);
    cmds_.emit(Op::CreateTextureArray, array.gpuId, array.width, array.height,
               static_cast<uint32_t>(members.size()), array.format, array.mips);
    uint32_t index = 0;
    while (index < textureArrays_.size() && textureArrays_[index].gpuId) ++index;
    if (index == textureArrays_.size()) textureArrays_.emplace_back();
    textureArrays_[index] = std::move(array);
    for (uint32_t layer = 0; layer < members.size(); ++layer) place(members[layer], index, layer);
    rest.swap(others);
  }
  pendingTextures_.clear();
}

// Gives every material created since the last frame its bind group (shared
// by materials binding the same arrays and samplers) and texture layers.
void World::resolveBindGroups() {
  if (!bindGroupsUnresolved_) return;
  bindGroupsUnresolved_ = false;
  for (size_t m = 0; m < materials_.size(); ++m) {
    Material& material = materials_[m];
    if (!material.alive || material.bindGroup) continue;
    GpuMaterial& gpu = gpuMaterials_[m];
    SharedBindGroup wanted;
    for (uint32_t i = 0; i < VRM_TEXTURE_SLOTS; ++i) {
      const uint32_t handle = material.textures[i];
      const Texture* t = handle && textures_[handle - 1].alive ? &textures_[handle - 1] : nullptr;
      wanted.key[i] = t ? textureArrays_[t->array - 1].gpuId : whiteTexture_;
      gpu.layers[i] = t ? t->layer : 0;
      const uint32_t sampler = material.samplers[i];
      wanted.key[VRM_TEXTURE_SLOTS + i] = sampler ? samplers_[sampler - 1].gpuId : defaultSampler_;
    }
    for (SharedBindGroup& shared : bindGroups_) {
      if (shared.refs && std::memcmp(shared.key, wanted.key, sizeof wanted.key) == 0) {
        material.bindGroup = shared.gpuId;
        ++shared.refs;
        break;
      }
    }
    if (!material.bindGroup) {
      material.bindGroup = wanted.gpuId = newId();
      wanted.refs = 1;
      uint32_t* w = cmds_.begin(Op::CreateBindGroup, 3 + VRM_TEXTURE_SLOTS * 2 * 5);
      *w++ = material.bindGroup;
      *w++ = materialLayout_;
      *w++ = VRM_TEXTURE_SLOTS * 2;
      for (uint32_t i = 0; i < VRM_TEXTURE_SLOTS * 2; ++i) {
        *w++ = i, *w++ = i < VRM_TEXTURE_SLOTS ? BindingKind::Texture : BindingKind::Sampler;
        *w++ = wanted.key[i];
        *w++ = 0, *w++ = 0;
      }
      SharedBindGroup* slot = nullptr;
      for (SharedBindGroup& shared : bindGroups_) {
        if (!shared.refs) slot = &shared;
      }
      if (!slot) slot = &bindGroups_.emplace_back();
      *slot = wanted;
    }
  }
  materialsDirty_ = true;
  drawListDirty_ = true;
}

uint32_t World::addSampler(uint32_t mag, uint32_t min, uint32_t mip, uint32_t addressU, uint32_t addressV) {
  if (mag > FilterMode::Linear || min > FilterMode::Linear || mip > FilterMode::Linear) return 0;
  if (addressU > AddressMode::MirrorRepeat || addressV > AddressMode::MirrorRepeat) return 0;
  // Equal samplers share one GPU sampler, so materials of avatars loaded
  // from the same model can share bind groups (and draws).
  const uint32_t key = mag | min << 2 | mip << 4 | addressU << 6 | addressV << 9;
  uint32_t id = 0;
  for (SharedSampler& shared : sharedSamplers_) {
    if (shared.refs && shared.key == key) id = shared.gpuId, ++shared.refs;
  }
  if (!id) {
    id = newId();
    out().emit(Op::CreateSampler, id, mag, min, mip, addressU, addressV, CompareFunction::None);
    SharedSampler* slot = nullptr;
    for (SharedSampler& shared : sharedSamplers_) {
      if (!shared.refs) slot = &shared;
    }
    if (!slot) slot = &sharedSamplers_.emplace_back();
    *slot = {key, id, 1};
  }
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
  for (SharedSampler& shared : sharedSamplers_) {
    if (shared.refs && shared.gpuId == samplers_[handle - 1].gpuId && --shared.refs == 0) {
      out().emit(Op::Destroy, ResourceKind::Sampler, shared.gpuId);
    }
  }
  samplers_[handle - 1].gpuId = 0;
  freeSamplers_.push_back(handle);
}

uint32_t World::addMaterial(const vrm_material_desc& desc) {
  if (desc.alphaMode > VRM_ALPHA_BLEND || desc.shading > VRM_SHADING_STANDARD) return 0;
  if (desc.outlineMode > VRM_OUTLINE_SCREEN || desc.shader >= shaders_.size()) return 0;
  for (float v : {desc.ior, desc.specular, desc.specularColor[0], desc.specularColor[1], desc.specularColor[2],
                  desc.clearcoat, desc.clearcoatRoughness, desc.lightmapIntensity}) {
    if (!std::isfinite(v) || v < 0) return 0;
  }
  if (desc.shader && shaders_[desc.shader].gpuId == 0) return 0;
  auto validTexture = [this](uint32_t t) {
    return t <= textures_.size() && (t == 0 || (textures_[t - 1].alive && !textures_[t - 1].standalone));
  };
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
  gpu.shading[2] = desc.normalScale;
  gpu.shading[3] = desc.shading == VRM_SHADING_STANDARD ? desc.occlusionStrength : desc.shadingShiftTextureScale;
  gpu.misc[0] = desc.outlineWidth, gpu.misc[1] = desc.alphaCutoff;
  gpu.misc[2] = desc.metallic, gpu.misc[3] = desc.roughness;
  rgb(gpu.uvAnimation, desc.uvAnimation, desc.giEqualization);
  static constexpr float kWhite[3] = {1, 1, 1};
  rgb(gpu.specular, desc.specularEnabled ? desc.specularColor : kWhite, desc.specularEnabled ? desc.specular : 1.0f);
  gpu.coat[0] = desc.ior > 0 ? desc.ior : 1.5f;
  gpu.coat[1] = std::clamp(desc.clearcoat, 0.0f, 1.0f);
  gpu.coat[2] = desc.clearcoatRoughness;
  gpu.coat[3] = desc.lightmapIntensity;
  gpu.flags[0] = desc.alphaMode;
  gpu.flags[1] = desc.shading;
  gpu.flags[2] = desc.outlineMode;
  for (uint32_t i = 0; i < VRM_TEXTURE_SLOTS; ++i) {
    if (textures[i]) gpu.flags[3] |= 1u << i;
    gpu.uv[i * 2][0] = uv[i][0], gpu.uv[i * 2][1] = uv[i][1], gpu.uv[i * 2][2] = uv[i][2];
    gpu.uv[i * 2 + 1][0] = uv[i][3], gpu.uv[i * 2 + 1][1] = uv[i][4], gpu.uv[i * 2 + 1][2] = uv[i][5];
  }
  if (desc.doubleSided) gpu.flags[3] |= kFlagDoubleSided;
  if (desc.shading == VRM_SHADING_STANDARD) gpu.flags[3] |= (desc.textureChannels & 15u) << 9;
  gpu.flags[3] |= (desc.texCoords & ((1u << VRM_TEXTURE_SLOTS) - 1)) << kTexCoordShift;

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

  // The bind group is made at the next frame, once the textures are in
  // their arrays (resolveBindGroups).
  std::memcpy(material.textures, textures, sizeof material.textures);
  std::memcpy(material.samplers, samplers, sizeof material.samplers);
  bindGroupsUnresolved_ = true;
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
  if (materials_[handle].bindGroup) releaseBindGroup(materials_[handle].bindGroup);
  materials_[handle].alive = false;
  materials_[handle].bindGroup = 0;
  freeMaterials_.push_back(handle);
}

void World::releaseBindGroup(uint32_t gpuId) {
  for (SharedBindGroup& shared : bindGroups_) {
    if (shared.refs && shared.gpuId == gpuId && --shared.refs == 0) {
      out().emit(Op::Destroy, ResourceKind::BindGroup, gpuId);
    }
  }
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
  drawListDirty_ = true;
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
  vrm_light_desc light{};
  light.type = VRM_LIGHT_DIRECTIONAL;
  light.decay = 2;
  for (int i = 0; i < 3; ++i) light.direction[i] = direction[i], light.color[i] = color[i];
  setLights(1, &light);
}

bool World::setLights(uint32_t count, const vrm_light_desc* lights) {
  if (count < 1 || count > VRM_MAX_LIGHTS) return false;
  vrm_light_desc checked[VRM_MAX_LIGHTS];
  for (uint32_t i = 0; i < count; ++i) {
    vrm_light_desc& l = checked[i] = lights[i];
    if (l.type > VRM_LIGHT_SPOT) return false;
    for (float v : {l.direction[0], l.direction[1], l.direction[2], l.position[0], l.position[1], l.position[2],
                    l.color[0], l.color[1], l.color[2], l.distance, l.decay, l.innerCone, l.outerCone}) {
      if (!std::isfinite(v)) return false;
    }
    if (l.distance < 0 || l.decay < 0 || l.innerCone < 0 || l.outerCone < 0) return false;
    if (l.type == VRM_LIGHT_SPOT) {
      l.outerCone = std::clamp(l.outerCone, 0.001f, 1.5707963f);
      l.innerCone = std::min(l.innerCone, l.outerCone);
    }
    const float len = std::sqrt(l.direction[0] * l.direction[0] + l.direction[1] * l.direction[1] + l.direction[2] * l.direction[2]);
    // Only directional lights and the key light (for its shadow) need one.
    if (!(len > 0)) {
      if (l.type != VRM_LIGHT_POINT) return false;
      l.direction[0] = 0, l.direction[1] = -1, l.direction[2] = 0;
    } else {
      for (float& v : l.direction) v /= len;
    }
  }
  std::memcpy(lights_, checked, count * sizeof(vrm_light_desc));
  lightCount_ = count;
  for (int i = 0; i < 3; ++i) lightDirection_[i] = lights_[0].direction[i], lightColor_[i] = lights_[0].color[i];
  return true;
}

bool World::setEnvironment(const vrm_environment_desc& desc) {
  for (float v : {desc.sky[0], desc.sky[1], desc.sky[2], desc.horizon[0], desc.horizon[1], desc.horizon[2],
                  desc.ground[0], desc.ground[1], desc.ground[2], desc.intensity, desc.rotation, desc.background,
                  desc.backgroundBlur}) {
    if (!std::isfinite(v)) return false;
  }
  if (desc.intensity < 0 || desc.background < 0) return false;
  if (desc.texture != environment_.texture) {
    if (desc.texture) {
      if (desc.texture > textures_.size()) return false;
      Texture& t = textures_[desc.texture - 1];
      // Only a texture that is still its own (not packed into an array yet).
      if (!t.alive || t.gpuId == 0) return false;
      const auto pending = std::find(pendingTextures_.begin(), pendingTextures_.end(), desc.texture);
      if (pending != pendingTextures_.end()) pendingTextures_.erase(pending);
      t.standalone = true;
    }
    environment_.texture = desc.texture;
    bindShadowGroup();
  }
  environment_ = desc;
  return true;
}

bool World::setPost(const vrm_post_desc& desc) {
  for (float v : {desc.bloomStrength, desc.bloomThreshold, desc.bloomRadius, desc.vignette, desc.vignetteRadius,
                  desc.brightness, desc.contrast, desc.saturation, desc.tint[0], desc.tint[1], desc.tint[2], desc.grain}) {
    if (!std::isfinite(v)) return false;
  }
  if (desc.bloomStrength < 0 || desc.brightness < 0 || desc.saturation < 0 || desc.grain < 0) return false;
  post_ = desc;
  post_.enabled = desc.enabled ? 1 : 0;
  post_.bloomRadius = std::clamp(desc.bloomRadius, 0.0f, 1.0f);
  post_.vignette = std::clamp(desc.vignette, 0.0f, 1.0f);
  return true;
}

namespace {
constexpr uint32_t kPostUniformBytes = 64;
constexpr uint32_t kPostLevels = 6;
enum PostPass : uint32_t { kPostBright = 0, kPostDown = 1, kPostUp = 2, kPostComposite = 3 };
}  // namespace

void World::releasePostTargets() {
  if (!postScene_) return;
  for (const PostLevel& level : postLevels_) {
    if (level.downGroup) out().emit(Op::Destroy, ResourceKind::BindGroup, level.downGroup);
    if (level.upGroup) out().emit(Op::Destroy, ResourceKind::BindGroup, level.upGroup);
    out().emit(Op::Destroy, ResourceKind::Texture, level.texture);
  }
  postLevels_.clear();
  out().emit(Op::Destroy, ResourceKind::BindGroup, postCompositeGroup_);
  out().emit(Op::Destroy, ResourceKind::Texture, postScene_);
  postScene_ = postCompositeGroup_ = 0;
  postWidth_ = postHeight_ = 0;
}

// The targets post-processing draws into, at the size of the frame; none
// while it is off.
void World::ensurePostTargets(uint32_t width, uint32_t height) {
  if (!post_.enabled || width == 0 || height == 0) {
    releasePostTargets();
    return;
  }
  const bool bloom = post_.bloomStrength > 0;
  if (postScene_ && postWidth_ == width && postHeight_ == height && bloom == !postLevels_.empty()) return;
  releasePostTargets();

  if (!postShader_) {
    postShader_ = newId();
    out().emit(Op::CreateShader, postShader_, CommandStream::ptr(shaders::post_wgsl), sizeof shaders::post_wgsl - 1);
    postLayout_ = newId();
    out().emit(Op::CreateBindGroupLayout, postLayout_, 4,
               0, ShaderStage::Fragment, BindingType::UniformBuffer,
               1, ShaderStage::Fragment, BindingType::Texture2D,
               2, ShaderStage::Fragment, BindingType::FilteringSampler,
               3, ShaderStage::Fragment, BindingType::Texture2D);
    const uint32_t pipelineLayout = newId();
    out().emit(Op::CreatePipelineLayout, pipelineLayout, 1, postLayout_);
    for (uint32_t pass = 0; pass < 4; ++pass) {
      postPipelines_[pass] = newId();
      // The pass doubling the bloom is laid over the level it draws into.
      const uint32_t flags = PipelineFlags::Plain | (pass == kPostUp ? PipelineFlags::AlphaBlend : 0u);
      out().emit(Op::CreatePipeline, postPipelines_[pass], postShader_, pipelineLayout, Topology::TriangleList,
                 CullMode::None, flags, pass + 1, 0u, 0u, 0u);
    }
    postUniform_ = newId();
    out().emit(Op::CreateBuffer, postUniform_, BufferUsage::Uniform, kPostUniformBytes, 0);
    postSampler_ = newId();
    out().emit(Op::CreateSampler, postSampler_, FilterMode::Linear, FilterMode::Linear, FilterMode::Nearest,
               AddressMode::ClampToEdge, AddressMode::ClampToEdge, CompareFunction::None);
  }

  postWidth_ = width, postHeight_ = height;
  postScene_ = newId();
  out().emit(Op::CreateTexture, postScene_, 0, 0, width, height, TextureFormat::Surface, 0);
  const auto group = [&](uint32_t source, uint32_t glow) {
    const uint32_t id = newId();
    out().emit(Op::CreateBindGroup, id, postLayout_, 4,
               0, BindingKind::Buffer, postUniform_, 0, kPostUniformBytes,
               1, BindingKind::Texture, source, 0, 0,
               2, BindingKind::Sampler, postSampler_, 0, 0,
               3, BindingKind::Texture, glow, 0, 0);
    return id;
  };
  if (bloom) {
    uint32_t w = width, h = height;
    while (postLevels_.size() < kPostLevels) {
      w = std::max(w / 2, 1u), h = std::max(h / 2, 1u);
      if (!postLevels_.empty() && std::min(w, h) < 4) break;
      PostLevel level;
      level.texture = newId();
      level.width = w, level.height = h;
      out().emit(Op::CreateTexture, level.texture, 0, 0, w, h, TextureFormat::Surface, 0);
      postLevels_.push_back(level);
    }
    for (size_t i = 0; i < postLevels_.size(); ++i) {
      postLevels_[i].downGroup = group(i == 0 ? postScene_ : postLevels_[i - 1].texture, whiteTexture2D_);
      if (i + 1 < postLevels_.size()) postLevels_[i].upGroup = group(postLevels_[i + 1].texture, whiteTexture2D_);
    }
  }
  postCompositeGroup_ = group(postScene_, bloom ? postLevels_[0].texture : whiteTexture2D_);
}

// The passes after the scene: the bloom down and up its levels, then the
// picture onto the canvas.
void World::renderPost() {
  float* u = postUniformData_;
  const bool bloom = !postLevels_.empty();
  u[0] = bloom ? post_.bloomStrength : 0.0f, u[1] = post_.bloomThreshold, u[2] = post_.bloomRadius, u[3] = 0;
  u[4] = post_.vignette, u[5] = post_.vignetteRadius, u[6] = u[7] = 0;
  u[8] = post_.brightness, u[9] = post_.contrast, u[10] = post_.saturation, u[11] = post_.grain;
  u[12] = post_.tint[0], u[13] = post_.tint[1], u[14] = post_.tint[2];
  u[15] = static_cast<float>(std::fmod(time_, 64.0));
  cmds_.emit(Op::WriteBuffer, postUniform_, 0, CommandStream::ptr(postUniformData_), kPostUniformBytes);
  const auto pass = [&](uint32_t target, uint32_t flags, uint32_t pipeline, uint32_t group) {
    cmds_.emit(Op::BeginPass, target, flags, CommandStream::f32(0.0f), CommandStream::f32(0.0f), CommandStream::f32(0.0f),
               CommandStream::f32(0.0f), CommandStream::f32(1.0f));
    cmds_.emit(Op::SetPipeline, postPipelines_[pipeline]);
    cmds_.emit(Op::SetBindGroup, 0, group);
    cmds_.emit(Op::Draw, 3u, 1u, 0u, 0u);
    cmds_.emit(Op::EndPass);
    ++drawCalls_;
  };
  for (size_t i = 0; i < postLevels_.size(); ++i) {
    pass(postLevels_[i].texture, PassFlags::Plain | PassFlags::ClearColor, i == 0 ? kPostBright : kPostDown, postLevels_[i].downGroup);
  }
  for (size_t i = postLevels_.size(); i-- > 1;) {
    pass(postLevels_[i - 1].texture, PassFlags::Plain, kPostUp, postLevels_[i - 1].upGroup);
  }
  pass(Target::Surface, PassFlags::Plain | PassFlags::ClearColor, kPostComposite, postCompositeGroup_);
}

void World::setEnvironmentSH(const float* sh27) {
  hasEnvSH_ = false;
  if (!sh27) return;
  for (int i = 0; i < 27; ++i) {
    if (!std::isfinite(sh27[i])) return;
  }
  std::memcpy(envSH_, sh27, sizeof envSH_);
  hasEnvSH_ = true;
}

bool World::setBackdrop(uint32_t texture, uint32_t fit) {
  if (fit > VRM_BACKDROP_FILL) return false;
  if (texture != backdropTexture_) {
    if (texture) {
      if (texture > textures_.size()) return false;
      Texture& t = textures_[texture - 1];
      if (!t.alive || t.gpuId == 0) return false;
      const auto pending = std::find(pendingTextures_.begin(), pendingTextures_.end(), texture);
      if (pending != pendingTextures_.end()) pendingTextures_.erase(pending);
      t.standalone = true;
    }
    backdropTexture_ = texture;
    bindShadowGroup();
  }
  backdropFit_ = fit;
  return true;
}

void World::setFog(uint32_t mode, const float* color, float near, float far, float density) {
  for (float v : {color[0], color[1], color[2], near, far, density}) {
    if (!std::isfinite(v)) return;
  }
  if (mode > VRM_FOG_EXP2 || (mode == VRM_FOG_LINEAR && !(far > near)) || density < 0) return;
  for (int i = 0; i < 3; ++i) fog_[i] = color[i];
  fog_[3] = density;
  fogParams_[0] = near, fogParams_[1] = far, fogParams_[2] = static_cast<float>(mode);
}

void World::setHemisphere(const float* sky, const float* ground) {
  std::memcpy(sky_, sky, sizeof sky_);
  std::memcpy(ground_, ground, sizeof ground_);
}

void World::setAmbient(const float* color) { std::memcpy(ambient_, color, sizeof ambient_); }

bool World::setShadow(const vrm_shadow_desc& desc) {
  const float values[] = {desc.bias, desc.normalBias, desc.radius, desc.intensity, desc.target[0], desc.target[1],
                          desc.target[2], desc.distance, desc.bounds[0], desc.bounds[1], desc.bounds[2],
                          desc.bounds[3], desc.near, desc.far};
  for (float v : values) {
    if (!std::isfinite(v)) return false;
  }
  if (!desc.fit && (desc.bounds[0] == desc.bounds[1] || desc.bounds[2] == desc.bounds[3] || desc.near == desc.far)) {
    return false;
  }
  shadow_ = desc;
  shadow_.mapSize = std::clamp(desc.mapSize, 16u, 8192u);
  shadow_.radius = std::max(desc.radius, 0.0f);
  shadow_.intensity = std::clamp(desc.intensity, 0.0f, 1.0f);
  ensureShadowMap();
  return true;
}

void World::setAvatarShadow(uint32_t handle, bool cast, bool receive) {
  Avatar* a = avatar(handle);
  if (!a) return;
  a->castShadow = cast;
  a->receiveShadow = receive;
  drawListDirty_ = true;
}

void World::setAvatarStatic(uint32_t handle, bool isStatic) {
  Avatar* a = avatar(handle);
  if (!a || a->isStatic == isStatic) return;
  a->isStatic = isStatic;
  a->staticDirty = true;
  a->culled = false;
  chunksDirty_ = true;
}

void World::invalidateAvatar(uint32_t handle) {
  if (Avatar* a = avatar(handle)) a->staticDirty = true;
}

void World::setAvatarVisible(uint32_t handle, bool visible) {
  Avatar* a = avatar(handle);
  if (!a || a->visible == visible) return;
  a->visible = visible;
  a->staticDirty = true;
  chunksDirty_ = drawListDirty_ = true;
}

void World::ensureShadowMap() {
  // A 1x1 map stands in while shadows are off: the main pass always binds one.
  const uint32_t size = shadow_.enabled ? shadow_.mapSize : 1;
  if (shadowTexture_ && size == shadowTextureSize_) return;
  const uint32_t previous = shadowTexture_;
  shadowTexture_ = newId();
  shadowTextureSize_ = size;
  out().emit(Op::CreateTexture, shadowTexture_, 0, 0, size, size, TextureFormat::Depth32Float, 0);
  bindShadowGroup();
  if (previous) out().emit(Op::Destroy, ResourceKind::Texture, previous);
}

// Group 2 of the main pass: the shadow map and the environment map (a white
// pixel when there is none).
void World::bindShadowGroup() {
  if (shadowBindGroup_) out().emit(Op::Destroy, ResourceKind::BindGroup, shadowBindGroup_);
  const uint32_t map = environment_.texture ? textures_[environment_.texture - 1].gpuId : whiteTexture2D_;
  shadowBindGroup_ = newId();
  out().emit(Op::CreateBindGroup, shadowBindGroup_, shadowLayout_, 4,
             0, BindingKind::Texture, shadowTexture_, 0, 0,
             1, BindingKind::Sampler, shadowSampler_, 0, 0,
             2, BindingKind::Texture, map, 0, 0,
             3, BindingKind::Sampler, envSampler_, 0, 0);
  if (backdropBindGroup_) out().emit(Op::Destroy, ResourceKind::BindGroup, backdropBindGroup_);
  backdropBindGroup_ = 0;
  if (backdropTexture_) {
    backdropBindGroup_ = newId();
    out().emit(Op::CreateBindGroup, backdropBindGroup_, shadowLayout_, 4,
               0, BindingKind::Texture, shadowTexture_, 0, 0,
               1, BindingKind::Sampler, shadowSampler_, 0, 0,
               2, BindingKind::Texture, textures_[backdropTexture_ - 1].gpuId, 0, 0,
               3, BindingKind::Sampler, backdropSampler_, 0, 0);
  }
}

namespace {

// Orthographic projection with WebGPU's 0..1 depth range.
math::Mat4 orthographic(float left, float right, float bottom, float top, float near, float far) {
  math::Mat4 r{};
  r.m[0] = 2.0f / (right - left);
  r.m[5] = 2.0f / (top - bottom);
  r.m[10] = -1.0f / (far - near);
  r.m[12] = -(right + left) / (right - left);
  r.m[13] = -(top + bottom) / (top - bottom);
  r.m[14] = -near / (far - near);
  r.m[15] = 1.0f;
  return r;
}

float maxScale(const math::Mat4& m) {
  float s = 0;
  for (int c = 0; c < 3; ++c) {
    s = std::max(s, m.m[c * 4] * m.m[c * 4] + m.m[c * 4 + 1] * m.m[c * 4 + 1] + m.m[c * 4 + 2] * m.m[c * 4 + 2]);
  }
  return std::sqrt(s);
}

}  // namespace

// Calls f(worldMatrix, radius) for spheres that together contain the
// avatar's meshes in their current pose: one per joint that moves vertices
// (radius scaled by the matrix), one per non-skinned primitive.
template <typename F>
void World::forEachBoundSphere(const Avatar& a, F&& f) const {
  for (const Skin& skin : a.skins) {
    for (size_t j = 0; j < skin.jointNodes.size(); ++j) {
      if (skin.jointRadius[j] >= 0) f(a.worldMatrices[skin.jointNodes[j]], skin.jointRadius[j]);
    }
  }
  for (const Primitive& prim : a.primitives) {
    if (!prim.skin) f(a.worldMatrices[prim.node], meshOf(prim).radius);
  }
}

// Sets frame.lightViewProj. Returns false when there is nothing to cast.
VRMJS_STAGE bool World::updateShadowCamera() {
  float* lightViewProj = frameUniformData_.lightViewProj;
  if (!shadow_.fit) {
    // As three.js: the light at target - direction x distance, looking at target.
    const float* t = shadow_.target;
    const float eye[3] = {t[0] - lightDirection_[0] * shadow_.distance, t[1] - lightDirection_[1] * shadow_.distance,
                          t[2] - lightDirection_[2] * shadow_.distance};
    const math::Mat4 view = math::lookAt(eye, t);
    const math::Mat4 proj = orthographic(shadow_.bounds[0], shadow_.bounds[1], shadow_.bounds[2], shadow_.bounds[3],
                                         shadow_.near, shadow_.far);
    math::mul(proj.m, view.m, lightViewProj);
    return true;
  }

  // Fit: bound every caster with spheres (one per influencing joint, which
  // contains the skinned mesh whatever the pose), in light space.
  const float origin[3] = {0, 0, 0};
  const math::Mat4 view = math::lookAt(origin, lightDirection_);
  float lo[3] = {INFINITY, INFINITY, INFINITY}, hi[3] = {-INFINITY, -INFINITY, -INFINITY};
  auto add = [&](const math::Mat4& world, float radius) {
    const math::Vec3 c = math::transformPoint(view, math::position(world));
    const float r = radius * maxScale(world);
    const float p[3] = {c.x, c.y, c.z};
    for (int i = 0; i < 3; ++i) lo[i] = std::min(lo[i], p[i] - r), hi[i] = std::max(hi[i], p[i] + r);
  };
  for (const auto& a : avatars_) {
    if (a && a->castShadow) forEachBoundSphere(*a, add);
  }
  if (!(lo[0] <= hi[0])) return false;
  // A square extent that changes in steps, centred on a texel corner, so
  // the map's texels stay put as the avatars move (no shimmering edges).
  float size = std::max(hi[0] - lo[0], hi[1] - lo[1]) + 2 * kShadowFitMargin;
  size = std::ceil(size / kShadowFitStep) * kShadowFitStep;
  const float texel = size / static_cast<float>(shadow_.mapSize);
  const float cx = std::round((lo[0] + hi[0]) * 0.5f / texel) * texel;
  const float cy = std::round((lo[1] + hi[1]) * 0.5f / texel) * texel;
  const float half = size * 0.5f;
  const math::Mat4 proj = orthographic(cx - half, cx + half, cy - half, cy + half, -hi[2] - kShadowFitMargin,
                                       -lo[2] + kShadowFitMargin);
  math::mul(proj.m, view.m, lightViewProj);
  return true;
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
  a.localMatrices.resize(nodeCount);
  a.localTrs.assign(size_t(nodeCount) * 10, std::numeric_limits<float>::quiet_NaN());  // nothing composed yet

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
    created->lodPhase = handle;
    avatars_[handle - 1] = std::move(created);
    frameOrderDirty_ = true;
    return handle;
  }
  created->lodPhase = static_cast<uint32_t>(avatars_.size() + 1);
  avatars_.push_back(std::move(created));
  frameOrderDirty_ = true;
  return static_cast<uint32_t>(avatars_.size());
}

void World::releasePrimitive(Primitive& prim) {
  // prim.vertices belongs to the avatar's vertex block.
  paletteSlots_.release(prim.palette);
  if (prim.accum.count) {
    // The accumulator must be zero for whoever gets these slots next.
    if (prim.morphedLastFrame) {
      out().emit(Op::ClearBuffer, accumBuffer_.id, prim.accum.start * accumBuffer_.elementBytes,
                 prim.accum.count * accumBuffer_.elementBytes);
    }
    accum_.release(prim.accum);
  }
  if (prim.morphSlot != kNone) {
    morphFlags_[prim.morphSlot] = 0;
    freeMorphSlots_.push_back(prim.morphSlot);
  }
  if (prim.mesh) releaseMesh(prim.mesh);
  prim = Primitive{};
  chunksDirty_ = drawListDirty_ = true;
}

void World::releaseMesh(uint32_t id) {
  Mesh& mesh = *meshes_[id - 1];
  if (--mesh.refs > 0) return;
  sourceVertices_.release(mesh.source);
  indices_.release(mesh.indices);
  indices_.release(mesh.firstPersonIndices);
  entries_.release(mesh.entries);
  meshes_[id - 1].reset();
  // Merged lists name meshes by id, which a new mesh may take.
  for (size_t i = merged_.size(); i-- > 0;) {
    const std::vector<uint32_t>& sig = merged_[i]->signature;
    bool uses = false;
    for (size_t k = 0; k < sig.size() && !uses; k += 3) uses = sig[k] == id;
    if (!uses) continue;
    indices_.release(merged_[i]->indices);
    merged_.erase(merged_.begin() + static_cast<std::ptrdiff_t>(i));
  }
}

uint32_t World::meshCount() const {
  uint32_t count = 0;
  for (const auto& mesh : meshes_) count += mesh ? 1 : 0;
  return count;
}

void World::destroyAvatar(uint32_t handle) {
  Avatar* a = avatar(handle);
  if (!a) return;
  for (Primitive& prim : a->primitives) releasePrimitive(prim);
  outputVertices_.release(a->vertexBlock);
  for (Skin& skin : a->skins) paletteSlots_.release(skin.palette);
  // What hangs on it stays where it is.
  for (const auto& other : avatars_) {
    if (other && other->parent == handle) other->parent = 0;
  }
  avatars_[handle - 1].reset();
  freeAvatars_.push_back(handle);
  frameOrderDirty_ = true;
}

bool World::attachAvatar(uint32_t handle, uint32_t parent, uint32_t node, const float* matrix16) {
  Avatar* a = avatar(handle);
  const Avatar* p = avatar(parent);
  if (!a || !p || node >= p->parents.size()) return false;
  for (int i = 0; i < 16; ++i) {
    if (!std::isfinite(matrix16[i])) return false;
  }
  // No cycles: the parent must not hang (however indirectly) on this avatar.
  for (uint32_t up = parent; up != 0; up = avatars_[up - 1]->parent) {
    if (up == handle) return false;
  }
  a->parent = parent;
  a->parentNode = node;
  std::memcpy(a->attachLocal.m, matrix16, sizeof(math::Mat4));
  frameOrderDirty_ = true;
  return true;
}

void World::detachAvatar(uint32_t handle) {
  Avatar* a = avatar(handle);
  if (!a || a->parent == 0) return;
  a->parent = 0;
  frameOrderDirty_ = true;
}

void World::setSpringFlags(uint32_t handle, uint32_t flags) {
  Avatar* a = avatar(handle);
  if (a && a->springs) a->springs->setFlags(flags & (VRM_SPRING_TIME_CORRECTED | VRM_SPRING_BONE_COLLISION));
}

bool World::setAvatarTransform(uint32_t handle, const float* matrix16) {
  Avatar* a = avatar(handle);
  if (!a || !matrix16) return false;
  std::memcpy(a->transform.m, matrix16, sizeof(math::Mat4));
  a->staticDirty = true;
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
  skin.jointRadius.assign(jointCount, -1.0f);
  skin.jointBox.assign(jointCount, Box{});
  a->lodRadius = -1;
  if (inverseBind) std::memcpy(skin.inverseBind.data(), inverseBind, size_t(jointCount) * sizeof(math::Mat4));
  if (!allocate(paletteSlots_, {&paletteBuffer_, &jointWorldBuffer_, &inverseBindBuffer_}, jointCount, skin.palette)) return 0;
  writeInverseBinds(skin.palette.start, skin.inverseBind.data(), jointCount);
  a->skins.push_back(std::move(skin));
  return static_cast<uint32_t>(a->skins.size());
}

// Inverse bind matrices as three rows each (they are affine).
void World::writeInverseBinds(uint32_t slot, const math::Mat4* matrices, uint32_t count) {
  if (!compute_) return;  // the CPU builds the palette (updatePalette)
  auto* rows = static_cast<float*>(stage(count * 48));
  if (!rows) return;
  for (uint32_t j = 0; j < count; ++j) {
    const float* m = matrices[j].m;
    for (int r = 0; r < 3; ++r) {
      for (int c = 0; c < 4; ++c) rows[j * 12 + r * 4 + c] = m[c * 4 + r];
    }
  }
  out().emit(Op::WriteBuffer, inverseBindBuffer_.id, slot * inverseBindBuffer_.elementBytes, CommandStream::ptr(rows),
             count * inverseBindBuffer_.elementBytes);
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

  const uint32_t targetCount = desc.morphTargetCount;
  const uint32_t indexCount = desc.indices ? desc.indexCount : n;
  Skin* skin = desc.skin ? &a->skins[desc.skin - 1] : nullptr;
  const uint32_t jointLimit = skin ? static_cast<uint32_t>(skin->jointNodes.size()) : 1;

  // Only the non-zero morph deltas are stored, per target, as sparse
  // entries. Also note how far each vertex can move (for the bounds).
  std::vector<MorphEntry> entries;
  std::vector<uint32_t> targetCounts(targetCount, 0);
  std::vector<float> morphReach(targetCount && desc.morphPositions ? n : 0, 0.0f);
  for (uint32_t t = 0; t < targetCount; ++t) {
    const size_t before = entries.size();
    for (uint32_t v = 0; v < n; ++v) {
      const size_t base = (size_t(t) * n + v) * 3;
      MorphEntry e{v, {0, 0, 0}, {0, 0, 0}};
      bool nonZero = false;
      for (int c = 0; c < 3; ++c) {
        if (desc.morphPositions) e.position[c] = desc.morphPositions[base + c];
        if (desc.morphNormals) e.normal[c] = desc.morphNormals[base + c];
        nonZero = nonZero || std::fabs(e.position[c]) > kMorphEpsilon || std::fabs(e.normal[c]) > kMorphEpsilon;
      }
      if (!nonZero) continue;
      entries.push_back(e);
      if (!morphReach.empty()) morphReach[v] = std::max(morphReach[v], math::length(math::load3(e.position)));
    }
    targetCounts[t] = static_cast<uint32_t>(entries.size() - before);
  }
  const uint32_t entryCount = static_cast<uint32_t>(entries.size());

  // First person (three-vrm's VRMFirstPerson.setup): skinned meshes in auto
  // mode drop every triangle with a vertex weighted to a joint at or below
  // the head. Which joints those are depends on this avatar's hierarchy.
  const int32_t head = a->humanoid ? a->humanoid->boneNodes[5] : -1;
  auto underHead = [&](int32_t node) {
    for (; node >= 0; node = a->parents[node]) {
      if (node == head) return true;
    }
    return false;
  };
  std::vector<uint8_t> erase;
  bool anyErased = false;
  if (desc.firstPerson == VRM_FIRST_PERSON_AUTO && head >= 0 && skin) {
    erase.resize(jointLimit);
    for (uint32_t j = 0; j < jointLimit; ++j) {
      erase[j] = underHead(static_cast<int32_t>(skin->jointNodes[j])) ? 1 : 0;
      anyErased = anyErased || erase[j];
    }
  }

  // Everything the shared mesh is built from goes into its key, so equal
  // keys mean interchangeable meshes.
  Hasher h;
  h.u32(n), h.u32(indexCount), h.u32(desc.indices ? desc.indexSize : 0), h.u32(targetCount);
  h.u32(skin ? jointLimit : 0), h.u32(anyErased ? 1 : 0);
  h.bytes(desc.positions, size_t(n) * 12);
  h.u32(desc.normals ? 1 : 0);
  if (desc.normals) h.bytes(desc.normals, size_t(n) * 12);
  h.u32(desc.uvs ? 1 : 0);
  if (desc.uvs) h.bytes(desc.uvs, size_t(n) * 8);
  // Scenery meshes that stand still are ordered into cells (their index order differs).
  const bool cluster = a->isStatic && !skin && targetCount == 0;
  h.u32((desc.uvs1 ? 1u : 0u) | (desc.colors ? 2u : 0u) | (cluster ? 4u : 0u));
  if (desc.uvs1) h.bytes(desc.uvs1, size_t(n) * 8);
  if (desc.colors) h.bytes(desc.colors, size_t(n) * 16);
  if (skin) {
    h.bytes(desc.joints, size_t(n) * 8);
    h.bytes(desc.weights, size_t(n) * 16);
    h.bytes(skin->inverseBind.data(), size_t(jointLimit) * sizeof(math::Mat4));
  }
  if (desc.indices) h.bytes(desc.indices, size_t(indexCount) * desc.indexSize);
  h.bytes(targetCounts.data(), targetCounts.size() * 4);
  h.bytes(entries.data(), entries.size() * sizeof(MorphEntry));
  if (anyErased) h.bytes(erase.data(), erase.size());

  uint32_t meshId = 0;
  for (size_t i = 0; i < meshes_.size() && !meshId; ++i) {
    const Mesh* m = meshes_[i].get();
    if (m && m->key[0] == h.a && m->key[1] == h.b && m->vertexCount == n) meshId = static_cast<uint32_t>(i + 1);
  }

  if (!meshId) {
    auto created = std::make_unique<Mesh>();
    Mesh& mesh = *created;
    mesh.key[0] = h.a, mesh.key[1] = h.b;
    mesh.vertexCount = n;
    auto fail = [&] {
      sourceVertices_.release(mesh.source);
      indices_.release(mesh.indices);
      indices_.release(mesh.firstPersonIndices);
      entries_.release(mesh.entries);
      return 0u;
    };
    if (!allocate(sourceVertices_, {&sourceBuffer_}, n, mesh.source) ||
        !allocate(indices_, {&indexBuffer_}, indexCount, mesh.indices) ||
        !allocate(entries_, {&entryBuffer_}, entryCount, mesh.entries)) {
      return fail();
    }
    auto* source = static_cast<SourceVertex*>(stage(n * sizeof(SourceVertex)));
    auto* indices = source ? static_cast<uint32_t*>(stage(indexCount * 4)) : nullptr;
    if (!indices) return fail();

    mesh.jointRadius.assign(skin ? jointLimit : 0, -1.0f);
    mesh.jointBox.assign(skin ? jointLimit : 0, Box{});
    mesh.box = Box{};
    for (uint32_t v = 0; v < n; ++v) {
      SourceVertex& out = source[v];
      std::memcpy(out.position, desc.positions + v * 3, sizeof out.position);
      if (desc.normals) {
        std::memcpy(out.normal, desc.normals + v * 3, sizeof out.normal);
      } else {
        out.normal[0] = 0, out.normal[1] = 1, out.normal[2] = 0;
      }
      out.u = desc.uvs ? desc.uvs[v * 2] : 0.0f;
      out.v = desc.uvs ? desc.uvs[v * 2 + 1] : 0.0f;

      // Drop out-of-range joints and non-positive weights, renormalize the
      // rest to sum to 1, then quantize so the quantized weights also sum to 1.
      uint16_t q[4] = {65535, 0, 0, 0};
      uint32_t joints[4] = {0, 0, 0, 0};
      if (skin) {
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
      out.joints[0] = joints[0] | (joints[1] << 16);
      out.joints[1] = joints[2] | (joints[3] << 16);
      out.weights[0] = uint32_t(q[0]) | (uint32_t(q[1]) << 16);
      out.weights[1] = uint32_t(q[2]) | (uint32_t(q[3]) << 16);

      // Caster bounds: how far each vertex (plus its largest morph offset)
      // reaches from the joints moving it, in their bind space.
      const float reach = morphReach.empty() ? 0.0f : morphReach[v];
      if (skin) {
        for (int k = 0; k < 4; ++k) {
          if (q[k] == 0) continue;
          const math::Vec3 local = math::transformPoint(skin->inverseBind[joints[k]], math::load3(out.position));
          float& r = mesh.jointRadius[joints[k]];
          r = std::max(r, math::length(local) + reach);
          const float p[3] = {local.x, local.y, local.z};
          mesh.jointBox[joints[k]].add(p, reach);
        }
      } else {
        mesh.box.add(out.position, reach);
        mesh.radius = std::max(mesh.radius, math::length(math::load3(out.position)) + reach);
      }
    }

    for (uint32_t i = 0; i < indexCount; ++i) {
      if (!desc.indices) {
        indices[i] = i;
      } else {
        indices[i] = desc.indexSize == 2 ? static_cast<const uint16_t*>(desc.indices)[i]
                                         : static_cast<const uint32_t*>(desc.indices)[i];
      }
    }

    mesh.targets.reserve(targetCount);
    for (uint32_t t = 0, start = 0; t < targetCount; start += targetCounts[t], ++t) {
      mesh.targets.push_back({mesh.entries.start + start, targetCounts[t]});
    }

    if (anyErased) {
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
      mesh.headless = true;
      const uint32_t keptCount = static_cast<uint32_t>(kept.size());
      if (keptCount) {
        auto* staged = static_cast<uint32_t*>(stage(keptCount * 4));
        if (!staged || !allocate(indices_, {&indexBuffer_}, keptCount, mesh.firstPersonIndices)) return fail();
        std::memcpy(staged, kept.data(), keptCount * 4);
        mesh.firstPersonData = std::move(kept);
        out().emit(Op::WriteBuffer, indexBuffer_.id, mesh.firstPersonIndices.start * 4, CommandStream::ptr(staged),
                   keptCount * 4);
      }
    }

    if (cluster) buildCells(desc.positions, indices, indexCount, mesh.cells);
    if (desc.uvs1 || desc.colors) {
      mesh.extras.resize(n);
      auto unorm = [](float c) { return static_cast<uint32_t>(std::lround((c > 0 ? (c < 1 ? c : 1.0f) : 0.0f) * 65535.0f)); };
      for (uint32_t v = 0; v < n; ++v) {
        ExtraVertex& e = mesh.extras[v];
        const float* uv = desc.uvs1 ? desc.uvs1 + v * 2 : nullptr;
        e.uv1[0] = uv && std::isfinite(uv[0]) && std::fabs(uv[0]) < kNoUv1 ? uv[0] : kNoUv1;
        e.uv1[1] = uv && std::isfinite(uv[1]) ? uv[1] : 0.0f;
        const float* c = desc.colors ? desc.colors + v * 4 : nullptr;
        e.color[0] = c ? unorm(c[0]) | (unorm(c[1]) << 16) : 0xffffffffu;
        e.color[1] = c ? unorm(c[2]) | (unorm(c[3]) << 16) : 0xffffffffu;
      }
    }
    mesh.indexData.assign(indices, indices + indexCount);
    CommandStream& o = out();
    o.emit(Op::WriteBuffer, sourceBuffer_.id, mesh.source.start * sourceBuffer_.elementBytes,
           CommandStream::ptr(source), n * sourceBuffer_.elementBytes);
    o.emit(Op::WriteBuffer, indexBuffer_.id, mesh.indices.start * 4, CommandStream::ptr(indices), indexCount * 4);
    if (entryCount && !compute_) {
      mesh.entryData.assign(entries.begin(), entries.end());  // summed on the CPU (collectMorphs)
    } else if (entryCount) {
      auto* staged = static_cast<MorphEntry*>(stage(entryCount * sizeof(MorphEntry)));
      if (!staged) return fail();
      std::memcpy(staged, entries.data(), entryCount * sizeof(MorphEntry));
      o.emit(Op::WriteBuffer, entryBuffer_.id, mesh.entries.start * entryBuffer_.elementBytes,
             CommandStream::ptr(staged), entryCount * entryBuffer_.elementBytes);
    }

    for (size_t i = 0; i < meshes_.size() && !meshId; ++i) {
      if (!meshes_[i]) meshId = static_cast<uint32_t>(i + 1);
    }
    if (!meshId) {
      meshes_.emplace_back();
      meshId = static_cast<uint32_t>(meshes_.size());
    }
    meshes_[meshId - 1] = std::move(created);
  }

  // The instance: its own accumulator and (unskinned) matrix slot. Output
  // vertices come from the avatar's block (see layoutAvatar).
  Mesh& mesh = *meshes_[meshId - 1];
  ++mesh.refs;
  Primitive prim;
  prim.node = desc.node;
  prim.skin = desc.skin;
  prim.material = desc.material;
  prim.mesh = meshId;
  if (!mesh.cells.empty()) {
    prim.cellStart = a->cellCount;
    a->cellCount += static_cast<uint32_t>(mesh.cells.size());
  }
  if (!mesh.extras.empty()) {
    a->hasExtras = a->extrasDirty = true;
    if (!extrasUsed_) {
      // The first avatar to need it: the stub becomes a full buffer.
      extrasUsed_ = true;
      out().emit(Op::Destroy, ResourceKind::Buffer, extraBuffer_.id);
      extraBuffer_.id = newId();
      out().emit(Op::CreateBuffer, extraBuffer_.id, extraBuffer_.usage, outputVertices_.capacity() * extraBuffer_.elementBytes, 0);
      bindGroupsDirty_ = true;
    }
  }
  bool ok = true;
  if (!skin) {
    ok = allocate(paletteSlots_, {&paletteBuffer_, &jointWorldBuffer_, &inverseBindBuffer_}, 1, prim.palette);
    const math::Mat4 identity = math::Mat4::identity();
    if (ok) writeInverseBinds(prim.palette.start, &identity, 1);
  }
  if (ok && targetCount > 0) ok = allocate(accum_, {&accumBuffer_}, n, prim.accum);
  if (!ok) {
    releasePrimitive(prim);
    return 0;
  }

  a->lodRadius = -1;  // bounds change
  if (skin) {
    for (uint32_t j = 0; j < jointLimit; ++j) {
      skin->jointRadius[j] = std::max(skin->jointRadius[j], mesh.jointRadius[j]);
      if (j < mesh.jointBox.size()) skin->jointBox[j].add(mesh.jointBox[j]);
    }
  }

  if (targetCount > 0) {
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
    if (freeMorphSlots_.empty()) {
      prim.morphSlot = static_cast<uint32_t>(morphFlags_.size());
      morphFlags_.push_back(0);
    } else {
      prim.morphSlot = freeMorphSlots_.back();
      freeMorphSlots_.pop_back();
    }
  }

  if (desc.firstPerson == VRM_FIRST_PERSON_FIRST_ONLY) prim.layers = kLayerFirst;
  if (desc.firstPerson == VRM_FIRST_PERSON_THIRD_ONLY) prim.layers = kLayerThird;
  if (desc.firstPerson == VRM_FIRST_PERSON_AUTO && head >= 0 && !skin && underHead(static_cast<int32_t>(desc.node))) {
    prim.layers = kLayerThird;
  }

  chunksDirty_ = drawListDirty_ = true;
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
  a->lodRadius = -1;  // the LOD anchor moves to the hips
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
  if (boneNodes[11] >= 0) h->ankleHeight[0] = rest[boneNodes[11]].m[13];
  if (boneNodes[15] >= 0) h->ankleHeight[1] = rest[boneNodes[15]].m[13];
  std::memcpy(h->final, h->pose, sizeof h->final);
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

VRMJS_STAGE void World::applyHumanoid(Avatar& a, const float* pose) {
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
  // Returns the material's index in boundMaterials, or kNone.
  auto bindMaterial = [&](uint32_t material) {
    if (material == 0 || material >= materials_.size() || !materials_[material].alive) return kNone;
    auto it = std::find(a->boundMaterials.begin(), a->boundMaterials.end(), material);
    if (it != a->boundMaterials.end()) return static_cast<uint32_t>(it - a->boundMaterials.begin());
    a->boundMaterials.push_back(material);
    a->materialScratch.emplace_back();
    return static_cast<uint32_t>(a->boundMaterials.size() - 1);
  };
  for (uint32_t i = 0; i < desc.colorBindCount; ++i) {
    if (desc.colorBindTypes[i] > VRM_COLOR_BIND_OUTLINE) continue;
    const uint32_t slot = bindMaterial(desc.colorBindMaterials[i]);
    if (slot == kNone) continue;
    ColorBind bind{slot, desc.colorBindTypes[i], {}};
    std::memcpy(bind.value, desc.colorBindValues + i * 4, sizeof bind.value);
    e.colorBinds.push_back(bind);
  }
  for (uint32_t i = 0; i < desc.uvBindCount; ++i) {
    const uint32_t slot = bindMaterial(desc.uvBindMaterials[i]);
    if (slot == kNone) continue;
    const float* so = desc.uvBindScaleOffset + i * 4;
    e.uvBinds.push_back({slot, {so[0], so[1]}, {so[2], so[3]}});
  }
  if (!e.colorBinds.empty() || !e.uvBinds.empty()) {
    a->materialExpressions.push_back(static_cast<uint32_t>(a->expressions.size()));
  }

  a->expressions.push_back(std::move(e));
  a->expressionWeights.push_back(0.0f);
  a->expressionOutput.push_back(0.0f);
  a->expressionInput.push_back(0.0f);
  a->expressionAccum.push_back(0.0f);
  a->expressionAccumWeight.push_back(0.0f);
  return static_cast<uint32_t>(a->expressions.size());
}

float* World::nodeMotion(uint32_t handle, uint32_t count) {
  Avatar* a = avatar(handle);
  if (!a || count > a->parents.size() * 4) return nullptr;
  const size_t size = size_t(count) * VRM_NODE_MOTION_FLOATS;
  if (a->nodeMotion.size() != size) {
    a->nodeMotion.assign(size, 0.0f);
    a->nodeMotionSaved.assign(size_t(count) * 4, 0.0f);
    for (uint32_t i = 0; i < count; ++i) a->nodeMotion[i * VRM_NODE_MOTION_FLOATS] = -1.0f;  // no node
  }
  return count ? a->nodeMotion.data() : nullptr;
}

const float* World::nodeWorlds(uint32_t handle) {
  Avatar* a = avatar(handle);
  return a && !a->worldMatrices.empty() ? a->worldMatrices[0].m : nullptr;
}

bool World::bounds(uint32_t handle, float* out6) {
  Avatar* a = avatar(handle);
  if (!a) return false;
  float lo[3] = {INFINITY, INFINITY, INFINITY}, hi[3] = {-INFINITY, -INFINITY, -INFINITY};
  // The corners of each joint's box, where the pose puts them: a skinned
  // vertex is a blend of points inside the boxes of the joints moving it.
  const auto add = [&](const math::Mat4& world, const Box& box) {
    if (box.empty()) return;
    for (int corner = 0; corner < 8; ++corner) {
      const math::Vec3 p = math::transformPoint(world, {corner & 1 ? box.hi[0] : box.lo[0], corner & 2 ? box.hi[1] : box.lo[1],
                                                        corner & 4 ? box.hi[2] : box.lo[2]});
      const float w[3] = {p.x, p.y, p.z};
      for (int k = 0; k < 3; ++k) lo[k] = std::min(lo[k], w[k]), hi[k] = std::max(hi[k], w[k]);
    }
  };
  for (const Skin& skin : a->skins) {
    for (size_t j = 0; j < skin.jointNodes.size(); ++j) add(a->worldMatrices[skin.jointNodes[j]], skin.jointBox[j]);
  }
  for (const Primitive& prim : a->primitives) {
    if (!prim.skin) add(a->worldMatrices[prim.node], meshOf(prim).box);
  }
  if (!(lo[0] <= hi[0]) || !std::isfinite(lo[0] + lo[1] + lo[2] + hi[0] + hi[1] + hi[2])) return false;
  for (int k = 0; k < 3; ++k) out6[k] = lo[k], out6[3 + k] = hi[k];
  return true;
}

float* World::ik(uint32_t handle) {
  Avatar* a = avatar(handle);
  if (!a || !a->humanoid) return nullptr;
  if (a->ik.empty()) {
    a->ik.assign(size_t(VRM_IK_LIMBS) * VRM_IK_FLOATS, 0.0f);
    for (int limb = 0; limb < VRM_IK_LIMBS; ++limb) a->ik[limb * VRM_IK_FLOATS + 11] = 1.0f;  // identity rotation
  }
  return a->ik.data();
}

const float* World::finalPose(uint32_t handle) {
  Avatar* a = avatar(handle);
  return a && a->humanoid ? a->humanoid->final : nullptr;
}

const float* World::finalExpressions(uint32_t handle) {
  Avatar* a = avatar(handle);
  return a ? a->expressionInput.data() : nullptr;
}

float* World::motionOverlay(uint32_t handle) {
  Avatar* a = avatar(handle);
  if (!a) return nullptr;
  const size_t size = VRM_MOTION_EXPRESSIONS + a->expressionWeights.size() * VRM_MOTION_EXPRESSION_FLOATS;
  if (a->motion.size() != size) {
    a->motion.assign(size, 0.0f);
    // Identity rotations: a zeroed overlay changes nothing.
    for (int b = 0; b < VRM_HUMAN_BONE_COUNT; ++b) {
      a->motion[b * VRM_MOTION_BONE_FLOATS + 3] = 1.0f;
      a->motion[b * VRM_MOTION_BONE_FLOATS + 8] = 1.0f;
    }
  }
  return a->motion.data();
}

float* World::expressionWeights(uint32_t handle) {
  Avatar* a = avatar(handle);
  return a && !a->expressionWeights.empty() ? a->expressionWeights.data() : nullptr;
}

VRMJS_STAGE void World::evaluateExpressions(Avatar& a) {
  for (MorphGroup& group : a.morphGroups) group.final = group.base;
  const size_t count = a.expressions.size();
  if (count == 0) return;

  // Binary expressions snap at 0.5. Then, as in three-vrm, each overriding
  // expression reduces its group's multiplier: 'block' by 1 when active,
  // 'blend' by its weight.
  // Most of an avatar's expressions are at zero; only the others are
  // visited (a zero weight neither overrides nor binds anything).
  float multiplier[4] = {1, 1, 1, 1};  // indexed by VRM_EXPRESSION_GROUP_*
  std::fill(a.expressionOutput.begin(), a.expressionOutput.end(), 0.0f);
  a.activeExpressions.clear();
  math::forEachNotZero(a.expressionInput.data(), count, [&](size_t i) {
    const Expression& e = a.expressions[i];
    float w = a.expressionInput[i];
    if (!std::isfinite(w)) w = 0;
    if (e.binary) w = w > 0.5f ? 1.0f : 0.0f;
    if (w == 0.0f) return;
    a.expressionOutput[i] = w;
    a.activeExpressions.push_back(static_cast<uint32_t>(i));
    for (int k = 0; k < 3; ++k) {
      if (e.overrides[k] == VRM_OVERRIDE_BLOCK) multiplier[k + 1] -= w > 0 ? 1.0f : 0.0f;
      if (e.overrides[k] == VRM_OVERRIDE_BLEND) multiplier[k + 1] -= w;
    }
  });
  for (float& m : multiplier) m = std::max(m, 0.0f);
  multiplier[0] = 1.0f;

  for (uint32_t i : a.activeExpressions) {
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
  // Most frames no expression with material binds is active: then there is
  // nothing to do, except once more after the last one turns off.
  bool active = false;
  for (uint32_t i : a.materialExpressions) active = active || a.expressionOutput[i] != 0.0f;
  if (!active && !a.materialBindsActive) return;
  a.materialBindsActive = active;

  for (size_t bound = 0; bound < a.boundMaterials.size(); ++bound) {
    const Material& mat = materials_[a.boundMaterials[bound]];
    std::memcpy(a.materialScratch[bound].colors, mat.initialColors, sizeof mat.initialColors);
    std::memcpy(a.materialScratch[bound].uv, mat.initialUv, sizeof mat.initialUv);
  }
  // Expressions in order, so each material sums its deltas as before.
  for (uint32_t i : a.materialExpressions) {
    const float w = a.expressionOutput[i];
    if (w == 0.0f) continue;
    for (const ColorBind& bind : a.expressions[i].colorBinds) {
      const float* initial = materials_[a.boundMaterials[bind.material]].initialColors[bind.type];
      float* color = a.materialScratch[bind.material].colors[bind.type];
      const int n = bind.type == VRM_COLOR_BIND_COLOR ? 4 : 3;
      for (int c = 0; c < n; ++c) color[c] += (bind.value[c] - initial[c]) * w;
    }
    for (const UvBind& bind : a.expressions[i].uvBinds) {
      const Material& mat = materials_[a.boundMaterials[bind.material]];
      auto& uv = a.materialScratch[bind.material].uv;
      for (uint32_t slot : kUvBindSlots) {
        const float* initial = mat.initialUv[slot];
        uv[slot][0] += (bind.scale[0] - initial[0]) * w;
        uv[slot][4] += (bind.scale[1] - initial[4]) * w;
        uv[slot][2] += (bind.offset[0] - initial[2]) * w;
        uv[slot][5] += (bind.offset[1] - initial[5]) * w;
      }
    }
  }
  for (size_t bound = 0; bound < a.boundMaterials.size(); ++bound) {
    const uint32_t m = a.boundMaterials[bound];
    if (!materials_[m].alive) continue;
    const auto& colors = a.materialScratch[bound].colors;
    const auto& uv = a.materialScratch[bound].uv;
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
  if (!a || desc.jointCount < 1 || desc.jointCount > 4096 || !desc.jointNodes || !desc.jointParams) return 0;
  if (!a->springs) a->springs = std::make_unique<SpringSystem>(static_cast<uint32_t>(a->parents.size()));
  std::vector<SpringParams> params(desc.jointCount);
  static_assert(sizeof(SpringParams) == VRM_SPRING_PARAM_FLOATS * sizeof(float));
  std::memcpy(params.data(), desc.jointParams, params.size() * sizeof(SpringParams));
  return a->springs->addSpring(desc.jointCount, desc.jointNodes, params.data(), desc.colliderCount, desc.colliders,
                               desc.center, a->parents.data(), a->trs.data(), desc.tailLength);
}

bool World::linkSprings(uint32_t handle, uint32_t a, uint32_t b, float stiffness) {
  Avatar* avatar_ = avatar(handle);
  return avatar_ && avatar_->springs && avatar_->springs->linkSprings(a, b, stiffness);
}

void World::clearSpringLinks(uint32_t handle) {
  Avatar* avatar_ = avatar(handle);
  if (avatar_ && avatar_->springs) avatar_->springs->clearLinks();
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

VRMJS_STAGE void World::updateSprings(Avatar& a, float dt, uint32_t frames) {
  const SpringNodes nodes{a.parents.data(), a.trs.data(), a.worldMatrices.data(), &a.transform, a.order.data(),
                          static_cast<uint32_t>(a.parents.size())};
  springWind_.time = time_;
  a.springs->update(dt, springWind_, springMaxStep_, nodes, frames);
}

bool World::setSpringLod(const vrm_spring_lod_desc& desc) {
  for (float t : desc.thresholds) {
    if (!std::isfinite(t) || t < 0) return false;
  }
  if (desc.thresholds[0] < desc.thresholds[1] || desc.thresholds[1] < desc.thresholds[2]) return false;
  springLod_ = desc;
  return true;
}

void World::setAvatarSpringLod(uint32_t handle, int32_t level) {
  Avatar* a = avatar(handle);
  if (a && level >= VRM_SPRING_LOD_AUTO && level <= VRM_SPRING_LOD_FROZEN) a->springLodOverride = level;
}

uint32_t World::avatarSpringLod(uint32_t handle) const {
  if (handle == 0 || handle > avatars_.size() || !avatars_[handle - 1]) return 0;
  return avatars_[handle - 1]->springLod;
}

// The avatar's spring level this frame (needs current world matrices).
VRMJS_STAGE uint32_t World::springLevel(Avatar& a) const {
  if (a.springLodOverride != VRM_SPRING_LOD_AUTO) return static_cast<uint32_t>(a.springLodOverride);
  if (!springLod_.enabled) return VRM_SPRING_LOD_FULL;
  // A sphere around the hips that held the meshes when first measured: an
  // O(1) bound per frame, loose enough for choosing an update rate.
  const int32_t hips = a.humanoid ? a.humanoid->boneNodes[0] : -1;
  const math::Mat4& anchor = hips >= 0 ? a.worldMatrices[hips] : a.transform;
  const float scale = std::max(maxScale(anchor), 1e-6f);
  const float c[3] = {anchor.m[12], anchor.m[13], anchor.m[14]};
  if (a.lodRadius < 0) {
    float reach = 0;
    forEachBoundSphere(a, [&](const math::Mat4& world, float r) {
      const float dx = world.m[12] - c[0], dy = world.m[13] - c[1], dz = world.m[14] - c[2];
      reach = std::max(reach, std::sqrt(dx * dx + dy * dy + dz * dz) + r * maxScale(world));
    });
    a.lodRadius = reach / scale;
  }
  const float radius = a.lodRadius * scale;
  if (!(radius > 0)) return VRM_SPRING_LOD_FULL;
  const float dx = c[0] - camera_[0], dy = c[1] - camera_[1], dz = c[2] - camera_[2];
  const float distance = std::sqrt(dx * dx + dy * dy + dz * dz);
  const float size = distance > radius ? radius / distance * lodScale_ : INFINITY;
  uint32_t level = size >= springLod_.thresholds[0]   ? VRM_SPRING_LOD_FULL
                   : size >= springLod_.thresholds[1] ? VRM_SPRING_LOD_HALF
                   : size >= springLod_.thresholds[2] ? VRM_SPRING_LOD_QUARTER
                                                      : VRM_SPRING_LOD_FROZEN;
  if (springLod_.offscreen && level < VRM_SPRING_LOD_QUARTER) {
    for (const auto& plane : frustum_) {
      if (plane[0] * c[0] + plane[1] * c[1] + plane[2] * c[2] + plane[3] < -radius) return VRM_SPRING_LOD_QUARTER;
    }
  }
  return level;
}

// Simulates the avatar's springs at its level of detail. Skipped frames
// leave the joints' last local rotations in place, so they follow their
// parents rigidly; the next step covers the banked time.
VRMJS_STAGE void World::runSprings(Avatar& a, float dt) {
  const uint32_t level = springLevel(a);
  const uint32_t previous = a.springLod;
  a.springLod = level;
  if (level == VRM_SPRING_LOD_FROZEN) {
    a.springBanked = 0, a.springBankedFrames = 0;
    return;
  }
  if (previous == VRM_SPRING_LOD_FROZEN) a.springs->reset();  // settle, do not snap from a stale state
  a.springBanked += dt;
  a.springBankedFrames += 1;
  const uint32_t stride = 1u << level;
  if (stride > 1 && (frameIndex_ + a.lodPhase) % stride != 0) return;
  float step = a.springBanked;
  uint32_t frames = a.springBankedFrames;
  a.springBanked = 0, a.springBankedFrames = 0;
  if (step > kMaxBankedStep) {
    // Too long to integrate in one go (a level change or a hitch): settle.
    a.springs->reset();
    step = dt, frames = 1;
  }
  updateSprings(a, step, frames);
}

// ---------------------------------------------------------------------------
// First person, constraints, look-at

bool World::setView(uint32_t handle, uint32_t view) {
  Avatar* a = avatar(handle);
  if (!a || view > VRM_VIEW_THIRD_PERSON) return false;
  a->view = view;
  drawListDirty_ = true;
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

VRMJS_STAGE void World::applyLookAt(Avatar& a) {
  LookAt& l = *a.lookAt;
  const Humanoid& h = *a.humanoid;
  float yaw = a.lookInput[0], pitch = a.lookInput[1];
  if (l.state[5] != 0) lookAtYawPitch(l, worldOf(rigNodes(a), h.boneNodes[5]), l.state + 2, yaw, pitch);
  if (!a.motion.empty()) {
    // The overlay's gaze wins over the target by its weight.
    const float* look = a.motion.data() + VRM_MOTION_LOOK;
    const float weight = std::min(std::max(look[2], 0.0f), 1.0f);
    yaw += (look[0] - yaw) * weight + look[3];
    pitch += (look[1] - pitch) * weight + look[4];
  }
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
VRMJS_STAGE const float* World::animate(Avatar& a, float dt) {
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

// Lays the motion overlay over the pose the animations left: each bone is
// turned towards the overlay's rotation by its weight, then turned further
// by the added rotation. Returns the pose to apply.
VRMJS_STAGE const float* World::overlayPose(Avatar& a, const float* pose) {
  Humanoid* h = a.humanoid.get();
  if (a.motion.empty() || !h || !pose) return pose;
  const float* m = a.motion.data();
  bool copied = pose == h->posed;
  const auto own = [&]() {
    if (!copied) std::memcpy(h->posed, pose, sizeof h->posed), copied = true;
  };
  for (int b = 0; b < VRM_HUMAN_BONE_COUNT; ++b) {
    const float* o = m + b * VRM_MOTION_BONE_FLOATS;
    const float weight = o[4];
    const bool added = o[5] != 0 || o[6] != 0 || o[7] != 0;
    if (!(weight > 0) && !added) continue;
    own();
    float* out = h->posed + b * 4;
    math::Quat q = math::normalize({out[0], out[1], out[2], out[3]});
    if (weight > 0) q = math::slerp(q, math::normalize({o[0], o[1], o[2], o[3]}), std::min(weight, 1.0f));
    // On top, about the bone's own axes as it now stands (what three.js's additive blending does):
    // a nod stays a nod whichever way the head is turned.
    if (added) q = math::mul(q, math::normalize({o[5], o[6], o[7], o[8]}));
    if (!std::isfinite(q.x + q.y + q.z + q.w)) continue;
    out[0] = q.x, out[1] = q.y, out[2] = q.z, out[3] = q.w;
  }
  const float* hips = m + VRM_MOTION_HIPS;
  if (hips[3] > 0 || hips[4] != 0 || hips[5] != 0 || hips[6] != 0) {
    own();
    float* out = h->posed + VRM_HUMAN_BONE_COUNT * 4;
    const float weight = std::min(std::max(hips[3], 0.0f), 1.0f);
    for (int k = 0; k < 3; ++k) {
      const float value = out[k] + (hips[k] - out[k]) * weight + hips[4 + k];
      if (std::isfinite(value)) out[k] = value;
    }
  }
  return copied ? h->posed : pose;
}

// The same for expressions, after look-at has had its say.
VRMJS_STAGE void World::overlayExpressions(Avatar& a) {
  if (a.motion.empty()) return;
  const float* m = a.motion.data() + VRM_MOTION_EXPRESSIONS;
  const size_t count = std::min(a.expressionInput.size(), (a.motion.size() - VRM_MOTION_EXPRESSIONS) / VRM_MOTION_EXPRESSION_FLOATS);
  for (size_t i = 0; i < count; ++i, m += VRM_MOTION_EXPRESSION_FLOATS) {
    const float weight = std::min(std::max(m[1], 0.0f), 1.0f);
    if (weight == 0 && m[2] == 0) continue;
    // Layers that add up stay within what an expression is made for (three-vrm clamps the same way).
    const float value = a.expressionInput[i] + (m[0] - a.expressionInput[i]) * weight + m[2];
    if (std::isfinite(value)) a.expressionInput[i] = std::min(std::max(value, 0.0f), 1.0f);
  }
}

// Rotations laid over any node, in its own local space. The node's transform is the application's
// to keep, so what is replaced is set aside and put back once the frame has used it.
VRMJS_STAGE void World::applyNodeMotion(Avatar& a) {
  const size_t count = a.nodeMotion.size() / VRM_NODE_MOTION_FLOATS;
  const size_t nodes = a.parents.size();
  for (size_t i = 0; i < count; ++i) {
    const float* m = &a.nodeMotion[i * VRM_NODE_MOTION_FLOATS];
    float* saved = &a.nodeMotionSaved[i * 4];
    saved[3] = std::numeric_limits<float>::quiet_NaN();  // nothing to put back
    if (!(m[0] >= 0) || m[0] >= float(nodes)) continue;
    float* trs = &a.trs[size_t(m[0]) * 10];
    const bool added = m[6] != 0 || m[7] != 0 || m[8] != 0;
    if (!(m[5] > 0) && !added) continue;
    math::Quat q = math::normalize({trs[3], trs[4], trs[5], trs[6]});
    if (m[5] > 0) q = math::slerp(q, math::normalize({m[1], m[2], m[3], m[4]}), std::min(m[5], 1.0f));
    if (added) q = math::mul(q, math::normalize({m[6], m[7], m[8], m[9]}));
    if (!std::isfinite(q.x + q.y + q.z + q.w)) continue;
    std::memcpy(saved, trs + 3, 4 * sizeof(float));
    trs[3] = q.x, trs[4] = q.y, trs[5] = q.z, trs[6] = q.w;
  }
}

VRMJS_STAGE void World::restoreNodeMotion(Avatar& a) {
  const size_t count = a.nodeMotion.size() / VRM_NODE_MOTION_FLOATS;
  for (size_t i = 0; i < count; ++i) {
    const float* saved = &a.nodeMotionSaved[i * 4];
    if (saved[3] != saved[3]) continue;
    std::memcpy(&a.trs[size_t(a.nodeMotion[i * VRM_NODE_MOTION_FLOATS]) * 10 + 3], saved, 4 * sizeof(float));
  }
}

// Two-bone inverse kinematics (see vrm_avatar_ik). The limb is solved in
// world space, in the plane it is already bent in: the upper bone and the
// middle one turn about the limb's own bend axis until the end is as far
// from the root as the target is, then the whole limb swings onto it.
VRMJS_STAGE void World::applyIk(Avatar& a) {
  using namespace math;
  // Upper, middle and end bone of each limb (indices into the humanoid).
  static const int kChains[VRM_IK_LIMBS][3] = {{18, 19, 20}, {22, 23, 24}, {9, 10, 11}, {13, 14, 15}};
  const Humanoid& h = *a.humanoid;
  // A node's world matrix from the transforms as they stand now (the frame's are not made yet).
  auto worldOf = [&](int32_t node, Mat4& out) {
    int32_t chain[96];
    int count = 0;
    for (int32_t n = node; n >= 0; n = a.parents[n]) {
      if (count == 96) return false;
      chain[count++] = n;
    }
    out = a.transform;
    for (int i = count - 1; i >= 0; --i) {
      const float* t = &a.trs[size_t(chain[i]) * 10];
      out = mul(out, compose(t, t + 3, t + 7));
    }
    return true;
  };
  auto unit = [](float v) { return std::min(std::max(v, 0.0f), 1.0f); };
  auto angle = [](float c) { return std::acos(std::min(std::max(c, -1.0f), 1.0f)); };
  const float scaleY = std::sqrt(a.transform.m[4] * a.transform.m[4] + a.transform.m[5] * a.transform.m[5] +
                                 a.transform.m[6] * a.transform.m[6]);
  for (int limb = 0; limb < VRM_IK_LIMBS; ++limb) {
    a.ikApplied[limb] = false;
    const float* g = &a.ik[size_t(limb) * VRM_IK_FLOATS];
    const bool foot = limb >= 2;
    const float weight = unit(g[3]), turnWeight = unit(g[12]), floorWeight = foot ? unit(g[14]) : 0;
    if (!(weight > 0) && !(turnWeight > 0) && !(floorWeight > 0)) continue;
    const int32_t n0 = h.boneNodes[kChains[limb][0]], n1 = h.boneNodes[kChains[limb][1]];
    const int32_t n2 = h.boneNodes[kChains[limb][2]];
    if (n0 < 0 || n1 < 0 || n2 < 0) continue;
    Mat4 w0, w1, w2, parent0 = a.transform, parent1, parent2;
    if (!worldOf(n0, w0) || !worldOf(n1, w1) || !worldOf(n2, w2)) continue;
    if (a.parents[n0] >= 0) worldOf(a.parents[n0], parent0);
    worldOf(a.parents[n1], parent1);
    worldOf(a.parents[n2], parent2);
    const Vec3 pa = position(w0), pb = position(w1), pc = position(w2);
    const Quat q0 = rotationOf(w0), q1 = rotationOf(w1), q2 = rotationOf(w2);
    const float lab = length(pb - pa), lcb = length(pc - pb);

    Vec3 target = pc;
    if (weight > 0) target = pc + (load3(g) - pc) * weight;
    if (floorWeight > 0) {
      const float lowest = g[13] + h.ankleHeight[limb - 2] * scaleY;
      if (target.y < lowest) target.y += (lowest - target.y) * floorWeight;
    }
    Quat swing = Quat::identity();  // turns the whole limb, about its root
    Quat bend = Quat::identity();   // turns the middle bone, about the bend axis
    const float reach = lab + lcb;
    const bool moved = length(target - pc) > 1e-6f * reach;
    if (moved && lab > 1e-6f && lcb > 1e-6f) {
      const Vec3 ac = normalize(pc - pa), ab = normalize(pb - pa), bc = normalize(pc - pb);
      // Never quite straight, never folded flat: both lose the bend axis.
      const float lat = std::min(std::max(length(target - pa), std::fabs(lab - lcb) + 1e-4f * reach), reach * 0.9999f);
      const Vec3 at = length(target - pa) > 1e-6f * reach ? normalize(target - pa) : ac;
      Vec3 axis = cross(ac, ab);
      if (length(axis) < 1e-4f) {
        // A straight limb has no bend axis of its own: knees fold forwards, elbows backwards.
        const Vec3 forward = normalize(Vec3{a.transform.m[8], a.transform.m[9], a.transform.m[10]});
        axis = cross(ac, foot ? forward : forward * -1.0f);
        if (length(axis) < 1e-4f) axis = cross(ac, Vec3{1, 0, 0});
      }
      axis = normalize(axis);
      const float rootNow = angle(dot(ac, ab)), middleNow = angle(dot(ab * -1.0f, bc));
      const float rootThen = angle((lcb * lcb - lab * lab - lat * lat) / (-2 * lab * lat));
      const float middleThen = angle((lat * lat - lab * lab - lcb * lcb) / (-2 * lab * lcb));
      const Quat open = axisAngle(axis.x, axis.y, axis.z, rootThen - rootNow);
      bend = axisAngle(axis.x, axis.y, axis.z, middleThen - middleNow);
      const Vec3 turn = cross(ac, at);
      const Quat onto = length(turn) > 1e-6f ? fromUnitVectors(ac, at) : Quat::identity();
      swing = mul(onto, open);
      if (g[7] > 0) {
        // Roll the limb about the line from its root to the target until the middle joint leans to the pole.
        const Vec3 middle = rotate(swing, pb - pa), pole = load3(g + 4) - pa;
        const Vec3 u = middle - at * dot(middle, at), v = pole - at * dot(pole, at);
        if (length(u) > 1e-5f * reach && length(v) > 1e-5f * reach) {
          const Vec3 un = normalize(u), vn = normalize(v);
          const float roll = std::atan2(dot(cross(un, vn), at), dot(un, vn)) * unit(g[7]);
          swing = mul(axisAngle(at.x, at.y, at.z, roll), swing);
        }
      }
    }
    // The end keeps the way it faced before, by as much as the limb was moved; or faces as told.
    const Quat carried = mul(swing, mul(bend, q2));
    Quat facing = moved ? slerp(carried, q2, std::max(weight, floorWeight)) : q2;
    if (turnWeight > 0) facing = slerp(facing, normalize({g[8], g[9], g[10], g[11]}), turnWeight);
    const Quat locals[3] = {
        mul(conjugate(rotationOf(parent0)), mul(swing, q0)),
        mul(conjugate(rotationOf(parent1)), mul(bend, q1)),
        mul(conjugate(mul(swing, mul(bend, rotationOf(parent2)))), facing),
    };
    const int32_t nodes[3] = {n0, n1, n2};
    bool finite = true;
    for (const Quat& q : locals) finite = finite && std::isfinite(q.x + q.y + q.z + q.w);
    if (!finite) continue;
    for (int k = 0; k < 3; ++k) {
      float* trs = &a.trs[size_t(nodes[k]) * 10];
      std::memcpy(a.ikSaved[limb][k], trs + 3, 4 * sizeof(float));
      const Quat q = normalize(locals[k]);
      trs[3] = q.x, trs[4] = q.y, trs[5] = q.z, trs[6] = q.w;
    }
    a.ikApplied[limb] = true;
  }
}

VRMJS_STAGE void World::restoreIk(Avatar& a) {
  static const int kChains[VRM_IK_LIMBS][3] = {{18, 19, 20}, {22, 23, 24}, {9, 10, 11}, {13, 14, 15}};
  for (int limb = VRM_IK_LIMBS - 1; limb >= 0; --limb) {
    if (!a.ikApplied[limb]) continue;
    for (int k = 0; k < 3; ++k) {
      std::memcpy(&a.trs[size_t(a.humanoid->boneNodes[kChains[limb][k]]) * 10 + 3], a.ikSaved[limb][k], 4 * sizeof(float));
    }
    a.ikApplied[limb] = false;
  }
}

// ---------------------------------------------------------------------------
// Per frame

VRMJS_STAGE void World::updateTransforms(Avatar& a) {
  for (uint32_t node : a.order) {
    const float* trs = &a.trs[size_t(node) * 10];
    float* cached = &a.localTrs[size_t(node) * 10];
    math::Mat4& local = a.localMatrices[node];
    if (!math::sameTrs(trs, cached)) {
      local = math::compose(trs, trs + 3, trs + 7);
      std::memcpy(cached, trs, 10 * sizeof(float));
    }
    const int32_t parent = a.parents[node];
    const math::Mat4& parentWorld = parent < 0 ? a.transform : a.worldMatrices[parent];
    math::mulAffine(parentWorld.m, local.m, a.worldMatrices[node].m);
  }
}

VRMJS_STAGE void World::updatePalette(Avatar& a) {
  // Each slot gets its node's world matrix as packed columns; the palette
  // kernel multiplies in the inverse bind on the GPU (palette.wgsl). The
  // mesh node's own transform does not apply to skinned meshes.
  auto store = [this](const math::Mat4& world, uint32_t slot) {
    math::storeAffineColumns(world, &jointWorlds_[size_t(slot) * 12]);
  };
  if (!compute_) {
    // No palette kernel: the CPU multiplies in the inverse binds and stores
    // the products' top three rows, which the feedback pass reads.
    auto storeRows = [this](const math::Mat4& world, const math::Mat4& inverseBind, uint32_t slot) {
      math::Mat4 m;
      math::mulAffine(world.m, inverseBind.m, m.m);
      float* rows = &jointWorlds_[size_t(slot) * 12];
      for (int r = 0; r < 3; ++r) {
        for (int c = 0; c < 4; ++c) rows[r * 4 + c] = m.m[c * 4 + r];
      }
    };
    for (const Skin& skin : a.skins) {
      for (size_t j = 0; j < skin.jointNodes.size(); ++j) {
        storeRows(a.worldMatrices[skin.jointNodes[j]], skin.inverseBind[j], skin.palette.start + static_cast<uint32_t>(j));
      }
    }
    const math::Mat4 identity = math::Mat4::identity();
    for (const Primitive& prim : a.primitives) {
      if (prim.palette.count) storeRows(a.worldMatrices[prim.node], identity, prim.palette.start);
    }
    return;
  }
  for (const Skin& skin : a.skins) {
    for (size_t j = 0; j < skin.jointNodes.size(); ++j) {
      store(a.worldMatrices[skin.jointNodes[j]], skin.palette.start + static_cast<uint32_t>(j));
    }
  }
  for (const Primitive& prim : a.primitives) {
    if (prim.palette.count) store(a.worldMatrices[prim.node], prim.palette.start);
  }
}

VRMJS_STAGE void World::collectMorphs(Avatar& a) {
  for (Primitive& prim : a.primitives) {
    if (prim.morphGroup == kNone) continue;
    const std::vector<float>& weights = a.morphGroups[prim.morphGroup].final;
    const Mesh& mesh = meshOf(prim);
    const std::vector<TargetRange>& targets = mesh.targets;
    bool morphed = false;
    if (!compute_) {
      // No morph kernel: sum the active targets into the accumulator here.
      if (accumData_.size() < size_t(accum_.capacity()) * 6) accumData_.resize(size_t(accum_.capacity()) * 6);
      float* acc = &accumData_[size_t(prim.accum.start) * 6];
      math::forEachNonZero(weights.data(), targets.size(), kWeightEpsilon, [&](size_t t) {
        if (targets[t].entryCount == 0) return;
        if (!morphed) std::memset(acc, 0, size_t(prim.accum.count) * 6 * sizeof(float));
        const float w = weights[t];
        const MorphEntry* e = &mesh.entryData[targets[t].entryStart - mesh.entries.start];
        for (uint32_t i = 0; i < targets[t].entryCount; ++i, ++e) {
          float* d = acc + size_t(e->vertex) * 6;
          for (int c = 0; c < 3; ++c) d[c] += e->position[c] * w, d[3 + c] += e->normal[c] * w;
        }
        morphed = true;
      });
      // Only this frame's sums are uploaded; an unmorphed primitive's flag
      // tells the shader to skip its stale sums.
      if (morphed) accumToClear_.push_back(prim.accum);
      prim.morphedLastFrame = morphed;
      if (morphFlags_[prim.morphSlot] != uint32_t(morphed)) {
        morphFlags_[prim.morphSlot] = morphed;
        morphFlagsDirty_ = true;
      }
      continue;
    }
    math::forEachNonZero(weights.data(), targets.size(), kWeightEpsilon, [&](size_t t) {
      if (targets[t].entryCount == 0) return;
      activeTargets_.push_back({targets[t].entryStart, targets[t].entryCount, entryTotal_, weights[t], prim.accum.start});
      entryTotal_ += targets[t].entryCount;
      morphed = true;
    });
    // Clear what this frame writes, and what the last frame left behind.
    if (morphed || prim.morphedLastFrame) accumToClear_.push_back(prim.accum);
    prim.morphedLastFrame = morphed;
    if (morphFlags_[prim.morphSlot] != uint32_t(morphed)) {
      morphFlags_[prim.morphSlot] = morphed;
      morphFlagsDirty_ = true;
    }
  }
}

void World::setMerging(bool enabled) {
  if (merging_ == enabled) return;
  merging_ = enabled;
  drawListDirty_ = true;
}

// Orders an avatar's primitives into merge groups and gives each group a
// contiguous run of output vertices, all in one block. Opaque and masked
// primitives with the same pipelines (surface, outline, shadow caster) and
// bind group form a group; the material can differ, as every output vertex
// carries its own. Blended primitives keep their draw order (render queue,
// then load order): runs of consecutive ones with the same state and no
// outline merge, since triangles blend in index order within a draw.
// Output vertices are rewritten every frame, so moving them is free.
void World::layoutAvatar(Avatar& a) {
  const uint32_t count = static_cast<uint32_t>(a.primitives.size());
  std::vector<uint32_t> order, starts;
  order.reserve(count);
  std::vector<uint8_t> placed(count, 0);
  auto sameState = [](const Material& m, const Material& o) {
    return o.pipeline == m.pipeline && o.outlinePipeline == m.outlinePipeline &&
           o.shadowPipeline == m.shadowPipeline && o.bindGroup == m.bindGroup;
  };
  std::vector<uint32_t> blended;
  for (uint32_t i = 0; i < count; ++i) {
    const Material& m = materials_[a.primitives[i].material];
    if (m.blend) blended.push_back(i);
    if (placed[i] || m.blend) continue;
    starts.push_back(static_cast<uint32_t>(order.size()));
    order.push_back(i);
    placed[i] = 1;
    if (!merging_) continue;
    for (uint32_t k = i + 1; k < count; ++k) {
      const Material& o = materials_[a.primitives[k].material];
      if (placed[k] || o.blend || !sameState(m, o)) continue;
      order.push_back(k);
      placed[k] = 1;
    }
  }
  // Blended, in draw order (buildDrawList's sort is stable).
  std::stable_sort(blended.begin(), blended.end(), [&](uint32_t x, uint32_t y) {
    return materials_[a.primitives[x].material].renderQueueOffset <
           materials_[a.primitives[y].material].renderQueueOffset;
  });
  for (size_t i = 0; i < blended.size(); ++i) {
    const Material& m = materials_[a.primitives[blended[i]].material];
    if (i == 0 || !merging_ || m.outlinePipeline) {
      starts.push_back(static_cast<uint32_t>(order.size()));
    } else {
      const Material& prev = materials_[a.primitives[blended[i - 1]].material];
      if (!sameState(prev, m) || prev.renderQueueOffset != m.renderQueueOffset) {
        starts.push_back(static_cast<uint32_t>(order.size()));
      }
    }
    order.push_back(blended[i]);
  }
  starts.push_back(count);

  uint32_t total = 0;
  for (const Primitive& prim : a.primitives) total += meshOf(prim).vertexCount;
  if (order == a.layoutOrder && starts == a.groupStarts && a.vertexBlock.count == total) return;
  a.layoutOrder = std::move(order);
  a.groupStarts = std::move(starts);
  chunksDirty_ = true;
  // Same size: keep the block, only the order inside changes.
  if (a.vertexBlock.count != total) {
    outputVertices_.release(a.vertexBlock);
    if (total && !allocate(outputVertices_, outputBuffers(), total, a.vertexBlock)) a.vertexBlock = Range{};
  }
  a.extrasDirty = a.hasExtras;
  uint32_t next = a.vertexBlock.start;
  for (uint32_t i : a.layoutOrder) {
    Primitive& prim = a.primitives[i];
    const uint32_t n = meshOf(prim).vertexCount;
    prim.vertices = a.vertexBlock.count ? Range{next, n} : Range{};
    next += n;
  }
}

std::vector<ArenaBuffer*> World::outputBuffers() {
  if (extrasUsed_) return {&skinnedBuffer_, &extraBuffer_};
  return {&skinnedBuffer_};
}

// Writes an avatar's second UV sets and colours where its vertices now are.
void World::writeExtras(Avatar& a) {
  a.extrasDirty = false;
  if (!extrasUsed_) return;
  for (const Primitive& prim : a.primitives) {
    if (!prim.vertices.count) continue;
    const Mesh& mesh = meshOf(prim);
    auto* staged = static_cast<ExtraVertex*>(stage(mesh.vertexCount * sizeof(ExtraVertex)));
    if (!staged) return;
    if (!mesh.extras.empty()) {
      std::memcpy(staged, mesh.extras.data(), mesh.vertexCount * sizeof(ExtraVertex));
    } else {
      for (uint32_t v = 0; v < mesh.vertexCount; ++v) staged[v] = {{kNoUv1, 0}, {0xffffffffu, 0xffffffffu}};
    }
    out().emit(Op::WriteBuffer, extraBuffer_.id, prim.vertices.start * extraBuffer_.elementBytes, CommandStream::ptr(staged),
               mesh.vertexCount * extraBuffer_.elementBytes);
  }
}

// Finds or builds the index list for a merged group's visible parts.
const Range* World::mergedIndices(const std::vector<uint32_t>& signature) {
  for (auto& m : merged_) {
    if (m->signature == signature) {
      m->used = true;
      return &m->indices;
    }
  }
  uint32_t total = 0;
  for (size_t k = 0; k < signature.size(); k += 3) {
    const Mesh& mesh = *meshes_[signature[k] - 1];
    total += static_cast<uint32_t>((signature[k + 1] ? mesh.firstPersonData : mesh.indexData).size());
  }
  auto created = std::make_unique<MergedIndices>();
  auto* staged = static_cast<uint32_t*>(stage(total * 4));
  if (!staged || !allocate(indices_, {&indexBuffer_}, total, created->indices)) return nullptr;
  uint32_t* out = staged;
  for (size_t k = 0; k < signature.size(); k += 3) {
    const Mesh& mesh = *meshes_[signature[k] - 1];
    const std::vector<uint32_t>& src = signature[k + 1] ? mesh.firstPersonData : mesh.indexData;
    const uint32_t offset = signature[k + 2];
    for (uint32_t index : src) *out++ = index + offset;
  }
  this->out().emit(Op::WriteBuffer, indexBuffer_.id, created->indices.start * 4, CommandStream::ptr(staged),
                   total * 4);
  created->signature = signature;
  created->used = true;
  merged_.push_back(std::move(created));
  return &merged_.back()->indices;
}

VRMJS_STAGE void World::buildDrawList() {
  drawList_.clear();
  drawSegments_.clear();
  for (auto& m : merged_) m->used = false;
  std::vector<uint32_t> signature;
  std::vector<std::pair<const Primitive*, const Range*>> visible;
  for (const auto& owned : avatars_) {
    if (!owned) continue;
    Avatar& a = *owned;
    layoutAvatar(a);
    if (!a.vertexBlock.count) continue;  // out of vertex memory
    if (a.hasExtras && a.extrasDirty) writeExtras(a);
    if (!a.visible) continue;
    for (size_t g = 0; g + 1 < a.groupStarts.size(); ++g) {
      visible.clear();
      for (uint32_t k = a.groupStarts[g]; k < a.groupStarts[g + 1]; ++k) {
        const Primitive& prim = a.primitives[a.layoutOrder[k]];
        const Mesh& mesh = meshOf(prim);
        const Range* indices = &mesh.indices;
        if (a.view == VRM_VIEW_FIRST_PERSON) {
          if (!(prim.layers & kLayerFirst)) continue;
          if (mesh.headless) indices = &mesh.firstPersonIndices;
        } else if (a.view == VRM_VIEW_THIRD_PERSON && !(prim.layers & kLayerThird)) {
          continue;
        }
        if (indices->count) visible.push_back({&prim, indices});
      }
      if (visible.empty()) continue;
      const Primitive& first = a.primitives[a.layoutOrder[a.groupStarts[g]]];
      DrawItem item{&a, visible[0].first, false, visible[0].second, visible[0].first->vertices.start};
      if (visible.size() > 1) {
        // Offsets are relative to the group's first vertex, so avatars
        // loaded from the same model share the list.
        signature.clear();
        for (const auto& [prim, indices] : visible) {
          const Mesh& mesh = meshOf(*prim);
          signature.insert(signature.end(), {prim->mesh, indices == &mesh.indices ? 0u : 1u,
                                             prim->vertices.start - first.vertices.start});
        }
        if (const Range* merged = mergedIndices(signature)) {
          item.indices = merged;
          item.vertexBase = first.vertices.start;
        } else {
          // No index memory: draw the parts one by one.
          for (const auto& [prim, indices] : visible) {
            drawList_.push_back({&a, prim, false, indices, prim->vertices.start});
            if (materials_[prim->material].outlinePipeline) {
              drawList_.push_back({&a, prim, true, indices, prim->vertices.start});
            }
          }
          continue;
        }
      }
      // Scenery: the cells of its meshes, as ranges of this draw's index list.
      if (a.isStatic && a.parent == 0 && a.cellCount) {
        item.segStart = static_cast<uint32_t>(drawSegments_.size());
        uint32_t offset = 0;
        for (const auto& [prim, indices] : visible) {
          const Mesh& mesh = meshOf(*prim);
          if (indices == &mesh.indices && !mesh.cells.empty()) {
            for (uint32_t c = 0; c < mesh.cells.size(); ++c) {
              drawSegments_.push_back({offset + mesh.cells[c].first, mesh.cells[c].count, prim->cellStart + c});
            }
          } else {
            drawSegments_.push_back({offset, indices->count, kNoSphere});
          }
          offset += indices->count;
        }
        item.segCount = static_cast<uint32_t>(drawSegments_.size()) - item.segStart;
      }
      drawList_.push_back(item);
      // MToon outlines draw right after their surface (three-vrm adds them
      // as a second material group of the same mesh).
      if (materials_[item.primitive->material].outlinePipeline) {
        item.outline = true;
        drawList_.push_back(item);
      }
    }
  }
  for (size_t i = merged_.size(); i-- > 0;) {
    if (merged_[i]->used) continue;
    indices_.release(merged_[i]->indices);
    merged_.erase(merged_.begin() + static_cast<std::ptrdiff_t>(i));
  }

  // Opaque and masked first, grouped by pipeline, bind group and mesh, so
  // that state changes are few and instances of a mesh (avatars loaded from
  // the same model) end up next to each other and draw as one; blended
  // last, by render queue offset, then load order.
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
    if (ma.bindGroup != mb.bindGroup) return ma.bindGroup < mb.bindGroup;
    return a.indices->start < b.indices->start;  // ranges are disjoint: equal start, same mesh
  });

  drawListDirty_ = false;
  drawsUploadPending_ = true;
  gpuDraws_.resize(drawList_.size());
  for (size_t i = 0; i < drawList_.size(); ++i) {
    gpuDraws_[i] = {drawList_[i].primitive->material, drawList_[i].avatar->receiveShadow ? 1u : 0u,
                    drawList_[i].vertexBase, drawList_[i].avatar->hasExtras && extrasUsed_ ? 1u : 0u};
  }
}

// The skin kernel's work list: every primitive instance in 64-vertex chunks.
VRMJS_STAGE void World::buildChunks() {
  chunks_.clear();
  feedbackRuns_.clear();
  // Without compute: one chunk per primitive instance, in each avatar's
  // output order, so a feedback pass over the avatar's block writes them
  // back to back.
  dynamicChunks_ = 0;
  for (const auto& a : avatars_) {
    if (compute_) break;
    if (!a || !a->vertexBlock.count || !a->visible) continue;
    const bool scenery = a->isStatic && a->parent == 0;
    FeedbackRun run{a->vertexBlock.start, a->vertexBlock.count, static_cast<uint32_t>(chunks_.size()), 0, scenery};
    for (uint32_t i : a->layoutOrder) {
      const Primitive& prim = a->primitives[i];
      const Mesh& mesh = meshOf(prim);
      const uint32_t paletteBase = prim.skin ? a->skins[prim.skin - 1].palette.start : prim.palette.start;
      chunks_.push_back({mesh.source.start, prim.vertices.start, mesh.vertexCount, paletteBase,
                         prim.accum.count ? prim.accum.start : kNoMorph, prim.material,
                         prim.accum.count ? prim.morphSlot : 0u});
    }
    run.chunks = static_cast<uint32_t>(chunks_.size()) - run.firstChunk;
    // Avatars whose blocks are neighbours share a pass.
    if (!feedbackRuns_.empty() && feedbackRuns_.back().scenery == run.scenery &&
        feedbackRuns_.back().output + feedbackRuns_.back().count == run.output) {
      feedbackRuns_.back().count += run.count;
      feedbackRuns_.back().chunks += run.chunks;
    } else {
      feedbackRuns_.push_back(run);
    }
  }
  // With compute: animated avatars first, then scenery.
  for (int pass = 0; pass < 2 && compute_; ++pass) {
   if (pass == 1) dynamicChunks_ = static_cast<uint32_t>(chunks_.size());
   for (const auto& a : avatars_) {
    if (!a || !a->visible || (a->isStatic && a->parent == 0) != (pass == 1)) continue;
    for (const Primitive& prim : a->primitives) {
      if (!prim.vertices.count) continue;  // not laid out (out of vertex memory)
      const Mesh& mesh = meshOf(prim);
      const uint32_t paletteBase = prim.skin ? a->skins[prim.skin - 1].palette.start : prim.palette.start;
      const uint32_t accumBase = prim.accum.count ? prim.accum.start : kNoMorph;
      for (uint32_t v = 0; v < mesh.vertexCount; v += kWorkgroupSize) {
        chunks_.push_back({mesh.source.start + v, prim.vertices.start + v,
                           std::min(kWorkgroupSize, mesh.vertexCount - v), paletteBase,
                           accumBase == kNoMorph ? kNoMorph : accumBase + v, prim.material,
                           accumBase == kNoMorph ? 0u : prim.morphSlot});
      }
    }
   }
  }
  ensureCapacity(chunkBuffer_, chunkCapacity_, static_cast<uint32_t>(chunks_.size() * sizeof(GpuChunk)));
  if (!chunks_.empty()) {
    cmds_.emit(Op::WriteBuffer, chunkBuffer_.id, 0, CommandStream::ptr(chunks_.data()),
               static_cast<uint32_t>(chunks_.size() * sizeof(GpuChunk)));
  }
  chunksDirty_ = false;
}

void World::flush() {
  releaseStaging();
  cmds_.clear();
  cmds_.append(setup_);
  setup_.clear();
}

void World::frame(float dt, uint32_t width, uint32_t height) {
  releaseStaging();
  cmds_.clear();
  cmds_.append(setup_);
  setup_.clear();
  inFrame_ = true;
  time_ += dt;
  // Textures and materials added since the last frame: into arrays, then
  // bind groups (after the creation commands above, in stream order).
  packTextures();
  resolveBindGroups();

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
  for (uint32_t i = 0; i < VRM_MAX_LIGHTS; ++i) {
    const vrm_light_desc& l = lights_[i];
    const bool on = i < lightCount_;
    const bool point = l.type != VRM_LIGHT_DIRECTIONAL;
    for (int k = 0; k < 3; ++k) {
      f.lightPositions[i][k] = point ? l.position[k] : -l.direction[k];
      f.lightColors[i][k] = on ? l.color[k] : 0.0f;
      f.lightDirections[i][k] = -l.direction[k];
    }
    f.lightPositions[i][3] = static_cast<float>(l.type);
    f.lightColors[i][3] = l.distance;
    f.lightParams[i][0] = l.decay;
    // The inner edge stays strictly inside the outer one (a smoothstep between them).
    f.lightParams[i][1] = std::cos(l.outerCone);
    f.lightParams[i][2] = std::max(std::cos(l.innerCone), f.lightParams[i][1] + 1e-4f);
  }
  for (int i = 0; i < 3; ++i) f.sky[i] = sky_[i], f.ground[i] = ground_[i];
  f.sky[3] = exposure_;
  std::memcpy(f.fog, fog_, sizeof f.fog);
  std::memcpy(f.fogParams, fogParams_, sizeof f.fogParams);
  f.shadowInfo[3] = static_cast<float>(toneMapping_);
  {
    const vrm_environment_desc& e = environment_;
    for (int i = 0; i < 3; ++i) {
      f.envSky[i] = e.sky[i];
      f.envHorizon[i] = e.horizon[i];
      f.envGround[i] = e.ground[i];
    }
    f.background[0] = e.background;
    f.background[1] = std::clamp(e.backgroundBlur, 0.0f, 1.0f);
    f.background[2] = e.texture ? 1.0f : 0.0f;
    f.background[3] = height ? static_cast<float>(width) / static_cast<float>(height) : 1.0f;
    f.backdrop[0] = backdropTexture_ ? 1.0f : 0.0f;
    f.backdrop[1] = static_cast<float>(backdropFit_);
    if (backdropTexture_) {
      const Texture& t = textures_[backdropTexture_ - 1];
      f.backdrop[2] = t.height ? static_cast<float>(t.width) / static_cast<float>(t.height) : 1.0f;
    }
    f.envParams[0] = e.intensity;
    f.envParams[1] = e.texture ? static_cast<float>(textures_[e.texture - 1].mips - 1) : 0.0f;
    f.envParams[2] = e.rotation / 6.2831853f;
    const bool floats = e.texture && textures_[e.texture - 1].format == TextureFormat::Rgba16Float;
    f.envParams[3] = e.intensity > 0 ? (e.texture ? (hasEnvSH_ ? 3.0f : 2.0f) : 1.0f) : 0.0f;
    if (floats) f.background[2] = 2.0f;
    for (int i = 0; i < 9; ++i) {
      for (int c = 0; c < 3; ++c) f.envSH[i][c] = hasEnvSH_ ? envSH_[i][c] : 0.0f;
    }
  }
  f.ground[3] = static_cast<float>(lightCount_);
  // Spring LOD: the view's planes (rows of viewProj, WebGPU 0..1 depth) and
  // the projection's scale, for on-screen size.
  ++frameIndex_;
  lodScale_ = proj.m[5];
  {
    const float* m = f.viewProj;
    auto row = [&](int r, int i) { return m[i * 4 + r]; };
    for (int i = 0; i < 4; ++i) {
      frustum_[0][i] = row(3, i) + row(0, i);
      frustum_[1][i] = row(3, i) - row(0, i);
      frustum_[2][i] = row(3, i) + row(1, i);
      frustum_[3][i] = row(3, i) - row(1, i);
      frustum_[4][i] = row(2, i);
      frustum_[5][i] = row(3, i) - row(2, i);
    }
    for (auto& plane : frustum_) {
      const float n = std::sqrt(plane[0] * plane[0] + plane[1] * plane[1] + plane[2] * plane[2]);
      if (n > 0) for (float& v : plane) v /= n;
    }
  }
  f.shadow[0] = shadow_.bias, f.shadow[1] = shadow_.normalBias, f.shadow[2] = shadow_.radius;
  f.shadow[3] = shadow_.intensity;
  f.shadowInfo[0] = static_cast<float>(shadowTextureSize_);
  f.shadowInfo[2] = static_cast<float>(height);

  // CPU side: pose -> node transforms -> expressions -> joint palette -> morphs.
  const uint32_t paletteCount = paletteSlots_.highWater();
  jointWorlds_.resize(size_t(paletteCount) * 12);
  activeTargets_.clear();
  accumToClear_.clear();
  entryTotal_ = 0;
  if (frameOrderDirty_) {
    // Free avatars first, then whatever hangs on something already listed.
    frameOrder_.clear();
    std::vector<uint8_t> listed(avatars_.size(), 0);
    for (bool added = true; added;) {
      added = false;
      for (uint32_t i = 0; i < avatars_.size(); ++i) {
        const Avatar* a = avatars_[i].get();
        if (!a || listed[i] || (a->parent != 0 && !listed[a->parent - 1])) continue;
        listed[i] = 1, added = true;
        frameOrder_.push_back(i);
      }
    }
    frameOrderDirty_ = false;
  }
  // Scenery is skinned again when it changes, and all of it when the work
  // list or the output buffer was rebuilt (a new buffer starts out empty).
  if (drawListDirty_) buildDrawList();
  const bool reskinScenery = chunksDirty_ || outputVertices_.capacity() != skinnedCapacity_;
  bool sceneryChanged = reskinScenery;
  culledAvatars_ = 0;
  culledCells_ = 0;
  for (const uint32_t slot : frameOrder_) {
    Avatar* a = avatars_[slot].get();
    if (a->parent != 0) {
      const Avatar& parent = *avatars_[a->parent - 1];
      math::mulAffine(parent.worldMatrices[a->parentNode].m, a->attachLocal.m, a->transform.m);
    }
    // Scenery that has not changed keeps last frame's palette and vertices.
    const bool scenery = a->isStatic && a->parent == 0;
    if (scenery && !a->staticDirty && !reskinScenery) {
      a->culled = false;
      if (a->staticBounds[3] >= 0) {
        for (const auto& plane : frustum_) {
          const float* b = a->staticBounds;
          if (plane[0] * b[0] + plane[1] * b[1] + plane[2] * b[2] + plane[3] < -b[3]) {
            a->culled = true;
            ++culledAvatars_;
            break;
          }
        }
      }
      continue;
    }
    const float* pose = overlayPose(*a, animate(*a, dt));
    if (a->humanoid && pose) std::memcpy(a->humanoid->final, pose, sizeof a->humanoid->final);
    if (a->humanoid && a->humanoid->enabled) applyHumanoid(*a, pose);
    if (a->lookAt && a->lookAt->enabled) applyLookAt(*a);
    overlayExpressions(*a);
    const bool nodeMotion = !a->nodeMotion.empty();
    if (nodeMotion) applyNodeMotion(*a);
    const bool ik = a->humanoid && !a->ik.empty();
    if (ik) applyIk(*a);
    if (a->constraints && a->constraintsEnabled) a->constraints->update(rigNodes(*a));
    updateTransforms(*a);
    if (ik) restoreIk(*a);
    if (nodeMotion) restoreNodeMotion(*a);
    if (a->springs && a->springsEnabled) runSprings(*a, dt);
    evaluateExpressions(*a);
    updatePalette(*a);
    collectMorphs(*a);
    if (scenery) {
      // A sphere around everything it draws, for culling it as a whole.
      a->staticDirty = false;
      a->culled = false;
      sceneryChanged = true;
      float lo[3] = {INFINITY, INFINITY, INFINITY}, hi[3] = {-INFINITY, -INFINITY, -INFINITY};
      forEachBoundSphere(*a, [&](const math::Mat4& world, float r) {
        const float reach = r * maxScale(world);
        for (int k = 0; k < 3; ++k) {
          lo[k] = std::min(lo[k], world.m[12 + k] - reach);
          hi[k] = std::max(hi[k], world.m[12 + k] + reach);
        }
      });
      if (lo[0] <= hi[0]) {
        const float dx = hi[0] - lo[0], dy = hi[1] - lo[1], dz = hi[2] - lo[2];
        a->staticBounds[0] = (lo[0] + hi[0]) * 0.5f, a->staticBounds[1] = (lo[1] + hi[1]) * 0.5f;
        a->staticBounds[2] = (lo[2] + hi[2]) * 0.5f;
        a->staticBounds[3] = 0.5f * std::sqrt(dx * dx + dy * dy + dz * dz);
      } else {
        a->staticBounds[3] = -1;
      }
      // And one around each cell of its meshes, for culling its parts.
      a->cellSpheres.resize(size_t(a->cellCount) * 4);
      for (const Primitive& prim : a->primitives) {
        const Mesh& mesh = meshOf(prim);
        const math::Mat4& world = a->worldMatrices[prim.node];
        const float scale = maxScale(world);
        for (size_t c = 0; c < mesh.cells.size() && prim.cellStart + c < a->cellCount; ++c) {
          float* sphere = &a->cellSpheres[(prim.cellStart + c) * 4];
          math::store3(math::transformPoint(world, math::load3(mesh.cells[c].center)), sphere);
          sphere[3] = mesh.cells[c].radius * scale;
        }
      }
    }
  }
  // The draw list only changes with primitives, views, shaders and shadow
  // flags; it is rebuilt (and re-uploaded) only then.
  if (drawListDirty_) buildDrawList();
  shadowActive_ = shadow_.enabled && updateShadowCamera();
  f.shadowInfo[1] = shadowActive_ ? 1.0f : 0.0f;

  if (ensureCapacity(drawBuffer_, drawCapacity_, static_cast<uint32_t>(gpuDraws_.size() * sizeof(GpuDraw)))) {
    drawsUploadPending_ = true;
  }
  if (ensureCapacity(materialBuffer_, materialCapacity_, static_cast<uint32_t>(gpuMaterials_.size() * sizeof(GpuMaterial)))) {
    materialsDirty_ = true;
  }
  ensureCapacity(activeBuffer_, activeCapacity_, static_cast<uint32_t>(activeTargets_.size() * sizeof(GpuActiveTarget)));
  if (ensureCapacity(morphFlagBuffer_, morphFlagCapacity_, static_cast<uint32_t>(morphFlags_.size() * 4))) {
    morphFlagsDirty_ = true;
  }
  if (chunksDirty_) {
    sceneryChanged = true;
    buildChunks();
  }
  if (bindGroupsDirty_) recreateBindGroups();

  // (The draw list may have been rebuilt, and the buffer regrown, since the check above.)
  if (outputVertices_.capacity() != skinnedCapacity_) sceneryChanged = true;
  skinnedCapacity_ = outputVertices_.capacity();
  // Frames in which no scenery changed skin the animated avatars only.
  const uint32_t chunkCount = compute_ && !sceneryChanged ? dynamicChunks_ : static_cast<uint32_t>(chunks_.size());
  lastSkinnedChunks_ = compute_ ? chunkCount : 0;
  params_[0] = chunkCount;
  params_[1] = entryTotal_;
  params_[2] = static_cast<uint32_t>(activeTargets_.size());
  params_[3] = paletteCount;

  static_assert(sizeof(FrameUniform) == kFrameUniformBytes);
  cmds_.emit(Op::WriteBuffer, frameUniform_, 0, CommandStream::ptr(&frameUniformData_), kFrameUniformBytes);
  cmds_.emit(Op::WriteBuffer, paramsUniform_, 0, CommandStream::ptr(params_), kParamsBytes);
  if (!jointWorlds_.empty()) {
    // Without compute, jointWorlds_ holds the finished palette.
    cmds_.emit(Op::WriteBuffer, compute_ ? jointWorldBuffer_.id : paletteBuffer_.id, 0,
               CommandStream::ptr(jointWorlds_.data()), static_cast<uint32_t>(jointWorlds_.size() * sizeof(float)));
  }
  if (drawsUploadPending_ && !gpuDraws_.empty()) {
    drawsUploadPending_ = false;
    cmds_.emit(Op::WriteBuffer, drawBuffer_.id, 0, CommandStream::ptr(gpuDraws_.data()),
               static_cast<uint32_t>(gpuDraws_.size() * sizeof(GpuDraw)));
  }
  if (materialsDirty_) {
    cmds_.emit(Op::WriteBuffer, materialBuffer_.id, 0, CommandStream::ptr(gpuMaterials_.data()),
               static_cast<uint32_t>(gpuMaterials_.size() * sizeof(GpuMaterial)));
    materialsDirty_ = false;
  }
  if (compute_ && !activeTargets_.empty()) {
    cmds_.emit(Op::WriteBuffer, activeBuffer_.id, 0, CommandStream::ptr(activeTargets_.data()),
               static_cast<uint32_t>(activeTargets_.size() * sizeof(GpuActiveTarget)));
  }
  if (morphFlagsDirty_ && !morphFlags_.empty()) {
    cmds_.emit(Op::WriteBuffer, morphFlagBuffer_.id, 0, CommandStream::ptr(morphFlags_.data()),
               static_cast<uint32_t>(morphFlags_.size() * 4));
  }
  morphFlagsDirty_ = false;
  for (const Range& range : accumToClear_) {
    if (compute_) {
      cmds_.emit(Op::ClearBuffer, accumBuffer_.id, range.start * accumBuffer_.elementBytes,
                 range.count * accumBuffer_.elementBytes);
    } else {
      cmds_.emit(Op::WriteBuffer, accumBuffer_.id, range.start * accumBuffer_.elementBytes,
                 CommandStream::ptr(&accumData_[size_t(range.start) * 6]), range.count * accumBuffer_.elementBytes);
    }
  }

  // Without compute: feedback passes skin the avatars' vertex blocks, one
  // draw per primitive instance (the instance index picks its chunk record).
  if (!compute_) {
    for (const FeedbackRun& run : feedbackRuns_) {
      if (run.scenery && !sceneryChanged) continue;
      lastSkinnedChunks_ += run.chunks;
      cmds_.emit(Op::BeginFeedbackPass, skinnedBuffer_.id, run.output * skinnedBuffer_.elementBytes,
                 run.count * skinnedBuffer_.elementBytes);
      cmds_.emit(Op::SetPipeline, feedbackPipeline_);
      cmds_.emit(Op::SetBindGroup, 0u, feedbackBindGroup_);
      cmds_.emit(Op::SetVertexBuffer, 0u, sourceBuffer_.id, 0u);
      for (uint32_t c = run.firstChunk; c < run.firstChunk + run.chunks; ++c) {
        cmds_.emit(Op::Draw, chunks_[c].count, 1u, chunks_[c].source, c);
      }
      cmds_.emit(Op::EndFeedbackPass);
    }
  }

  // GPU vertex processing: joint palette, morphs, then skin every instance's
  // vertices once.
  if (chunkCount > 0 && compute_) {
    // Profiling: each dispatch in its own pass, so pass timestamps time it.
    auto split = [&] {
      if (!profiling_) return;
      cmds_.emit(Op::EndComputePass);
      cmds_.emit(Op::BeginComputePass);
    };
    cmds_.emit(Op::BeginComputePass);
    if (paletteCount > 0) {
      cmds_.emit(Op::SetPipeline, palettePipeline_);
      cmds_.emit(Op::SetBindGroup, 0, paletteBindGroup_);
      dispatchFor(cmds_, paletteCount);
      split();
    }
    cmds_.emit(Op::SetBindGroup, 0, computeBindGroup_);
    if (entryTotal_ > 0) {
      cmds_.emit(Op::SetPipeline, morphPipeline_);
      dispatchFor(cmds_, entryTotal_);
      split();
      cmds_.emit(Op::SetBindGroup, 0, computeBindGroup_);
    }
    cmds_.emit(Op::SetPipeline, skinPipeline_);
    cmds_.emit(Op::Dispatch, std::min(chunkCount, kMaxWorkgroupsPerDimension),
               (chunkCount + kMaxWorkgroupsPerDimension - 1) / kMaxWorkgroupsPerDimension, 1u);
    cmds_.emit(Op::EndComputePass);
  }

  if (shadowActive_) renderShadowMap();

  drawCalls_ = 0;
  // With post-processing the scene goes into a texture, and from there to the canvas.
  ensurePostTargets(width, height);
  cmds_.emit(Op::BeginPass, postScene_ ? postScene_ : uint32_t(Target::Surface), PassFlags::ClearColor | PassFlags::ClearDepth,
             CommandStream::f32(clear_[0]), CommandStream::f32(clear_[1]), CommandStream::f32(clear_[2]),
             CommandStream::f32(clear_[3]), CommandStream::f32(1.0f));
  if (environment_.background > 0 || backdropTexture_) {
    cmds_.emit(Op::SetPipeline, skyPipeline_);
    cmds_.emit(Op::SetBindGroup, 0, frameBindGroup_);
    cmds_.emit(Op::SetBindGroup, 1, backdropTexture_ ? backdropBindGroup_ : shadowBindGroup_);
    cmds_.emit(Op::Draw, 3u, 1u, 0u, 0u);
    ++drawCalls_;
  }
  if (!drawList_.empty()) {
    cmds_.emit(Op::SetBindGroup, 0, frameBindGroup_);
    cmds_.emit(Op::SetBindGroup, 2, shadowBindGroup_);
    cmds_.emit(Op::SetIndexBuffer, indexBuffer_.id, IndexFormat::Uint32, 0);
    uint32_t pipeline = 0, bindGroup = 0;
    for (uint32_t i = 0; i < drawList_.size();) {
      const Material& mat = materials_[drawList_[i].primitive->material];
      const uint32_t wanted = drawList_[i].outline ? mat.outlinePipeline : mat.pipeline;
      if (wanted != pipeline) {
        pipeline = wanted;
        cmds_.emit(Op::SetPipeline, pipeline);
      }
      if (mat.bindGroup != bindGroup) {
        bindGroup = mat.bindGroup;
        cmds_.emit(Op::SetBindGroup, 1, bindGroup);
      }
      // Instance k of the draw reads draw record i + k (its material and
      // vertex range).
      const Range& indices = *drawList_[i].indices;
      // Without compute each draw binds its own vertices, so none instance together.
      const uint32_t run = compute_ ? instanceRun(i, false) : 1;
      // Scenery out of view (drawn alone: instanced copies stay together).
      if (run == 1 && drawList_[i].avatar->culled) {
        ++i;
        continue;
      }
      if (!compute_) {
        cmds_.emit(Op::SetVertexBuffer, 0u, skinnedBuffer_.id, drawList_[i].vertexBase * skinnedBuffer_.elementBytes);
        cmds_.emit(Op::SetVertexBuffer, 1u, extraBuffer_.id, drawList_[i].vertexBase * extraBuffer_.elementBytes);
      }
      // Scenery drawn alone: only the cells in view, neighbouring ones in one draw.
      const DrawItem& d = drawList_[i];
      if (run == 1 && d.segCount && d.avatar->isStatic && d.avatar->cellSpheres.size() >= size_t(d.avatar->cellCount) * 4) {
        uint32_t first = 0, count = 0;
        auto emitRange = [&] {
          if (!count) return;
          cmds_.emit(Op::DrawIndexed, count, 1u, indices.start + first, 0u, i);
          ++drawCalls_;
          count = 0;
        };
        for (uint32_t s = d.segStart; s < d.segStart + d.segCount; ++s) {
          const DrawSegment& seg = drawSegments_[s];
          bool inView = true;
          if (seg.sphere != kNoSphere) {
            const float* b = &d.avatar->cellSpheres[size_t(seg.sphere) * 4];
            for (const auto& plane : frustum_) {
              if (plane[0] * b[0] + plane[1] * b[1] + plane[2] * b[2] + plane[3] < -b[3]) {
                inView = false;
                break;
              }
            }
          }
          if (!inView) {
            ++culledCells_;
            continue;
          }
          if (count && seg.first >= first + count && seg.first - (first + count) <= kCellBridge) {
            count = seg.first + seg.count - first;
          } else {
            emitRange();
            first = seg.first, count = seg.count;
          }
        }
        emitRange();
        ++i;
        continue;
      }
      cmds_.emit(Op::DrawIndexed, indices.count, run, indices.start, 0u, i);
      i += run;
      ++drawCalls_;
    }
  }
  cmds_.emit(Op::EndPass);
  if (postScene_) renderPost();
  inFrame_ = false;
}

uint32_t World::instanceRun(uint32_t first, bool shadow) const {
  const DrawItem& d = drawList_[first];
  const Material& m = materials_[d.primitive->material];
  uint32_t n = 1;
  for (uint32_t i = first + 1; i < drawList_.size(); ++i, ++n) {
    const DrawItem& e = drawList_[i];
    if (e.indices != d.indices || e.outline != d.outline) break;  // same mesh and index set
    const Material& me = materials_[e.primitive->material];
    if (me.bindGroup != m.bindGroup) break;
    if (shadow ? me.shadowPipeline != m.shadowPipeline || !e.avatar->castShadow
               : (e.outline ? me.outlinePipeline != m.outlinePipeline : me.pipeline != m.pipeline)) {
      break;
    }
  }
  return n;
}

void World::renderShadowMap() {
  cmds_.emit(Op::BeginPass, shadowTexture_, PassFlags::ClearDepth, 0u, 0u, 0u, 0u, CommandStream::f32(1.0f));
  cmds_.emit(Op::SetBindGroup, 0, frameBindGroup_);
  cmds_.emit(Op::SetIndexBuffer, indexBuffer_.id, IndexFormat::Uint32, 0);
  // The main pass's draw list (same views and layers, as three.js uses the
  // camera's layers), minus outlines (the caster pipeline covers them) and
  // avatars that do not cast. The instance index still picks the draw record.
  uint32_t pipeline = 0, bindGroup = 0;
  for (uint32_t i = 0; i < drawList_.size();) {
    const DrawItem& d = drawList_[i];
    if (d.outline || !d.avatar->castShadow) {
      ++i;
      continue;
    }
    const Material& mat = materials_[d.primitive->material];
    if (mat.shadowPipeline != pipeline) {
      pipeline = mat.shadowPipeline;
      cmds_.emit(Op::SetPipeline, pipeline);
    }
    if (mat.bindGroup != bindGroup) {
      bindGroup = mat.bindGroup;
      cmds_.emit(Op::SetBindGroup, 1, bindGroup);
    }
    const uint32_t run = compute_ ? instanceRun(i, true) : 1;
    if (!compute_) cmds_.emit(Op::SetVertexBuffer, 0u, skinnedBuffer_.id, d.vertexBase * skinnedBuffer_.elementBytes);
    cmds_.emit(Op::DrawIndexed, d.indices->count, run, d.indices->start, 0u, i);
    i += run;
  }
  cmds_.emit(Op::EndPass);
}

}  // namespace vrmjs
