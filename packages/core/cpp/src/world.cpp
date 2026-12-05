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
constexpr uint32_t kNone = 0xffffffffu;
const uint32_t kWhitePixel = 0xffffffffu;

uint32_t align4(uint32_t bytes) { return (bytes + 3u) & ~3u; }

}  // namespace

World::World() {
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
  shader_ = newId();
  setup_.emit(Op::CreateShader, shader_, CommandStream::ptr(shaders::unlit_wgsl), sizeof shaders::unlit_wgsl - 1);

  frameLayout_ = newId();
  setup_.emit(Op::CreateBindGroupLayout, frameLayout_, 4,
              0, ShaderStage::Vertex, BindingType::UniformBuffer,
              1, ShaderStage::Vertex, BindingType::ReadOnlyStorageBuffer,
              2, ShaderStage::Vertex, BindingType::ReadOnlyStorageBuffer,
              3, ShaderStage::Vertex | ShaderStage::Fragment, BindingType::ReadOnlyStorageBuffer);

  materialLayout_ = newId();
  setup_.emit(Op::CreateBindGroupLayout, materialLayout_, 2,
              0, ShaderStage::Fragment, BindingType::Texture2D,
              1, ShaderStage::Fragment, BindingType::FilteringSampler);

  pipelineLayout_ = newId();
  setup_.emit(Op::CreatePipelineLayout, pipelineLayout_, 2, frameLayout_, materialLayout_);

  frameUniform_ = newId();
  setup_.emit(Op::CreateBuffer, frameUniform_, BufferUsage::Uniform, kFrameUniformBytes, 0);

  // Storage buffers start small and grow by doubling.
  ensureCapacity(jointBuffer_, 64 * 64);
  ensureCapacity(drawBuffer_, 64 * sizeof(GpuDraw));
  ensureCapacity(materialBuffer_, 16 * sizeof(GpuMaterial));
  createFrameBindGroup();

  whiteTexture_ = newId();
  setup_.emit(Op::CreateTexture, whiteTexture_, 0, CommandStream::ptr(&kWhitePixel), 1, 1,
              TextureFormat::Rgba8UnormSrgb, 0);

  defaultSampler_ = newId();
  setup_.emit(Op::CreateSampler, defaultSampler_, FilterMode::Linear, FilterMode::Linear, FilterMode::Linear,
              AddressMode::Repeat, AddressMode::Repeat);
}

bool World::ensureCapacity(GrowableBuffer& buffer, uint32_t bytes) {
  if (buffer.id != 0 && bytes <= buffer.capacity) return false;
  uint32_t capacity = buffer.capacity ? buffer.capacity : 256;
  while (capacity < bytes) capacity *= 2;
  // A resize lands either in setup_ (before the first frame) or in the
  // current frame's stream; both run before any draw that uses it.
  CommandStream& out = buffer.id == 0 ? setup_ : cmds_;
  if (buffer.id != 0) out.emit(Op::Destroy, ResourceKind::Buffer, buffer.id);
  buffer.id = newId();
  buffer.capacity = capacity;
  out.emit(Op::CreateBuffer, buffer.id, BufferUsage::Storage, capacity, 0);
  return true;
}

void World::createFrameBindGroup() {
  CommandStream& out = frameBindGroup_ == 0 ? setup_ : cmds_;
  if (frameBindGroup_ != 0) out.emit(Op::Destroy, ResourceKind::BindGroup, frameBindGroup_);
  frameBindGroup_ = newId();
  out.emit(Op::CreateBindGroup, frameBindGroup_, frameLayout_, 4,
           0, BindingKind::Buffer, frameUniform_, 0, kFrameUniformBytes,
           1, BindingKind::Buffer, jointBuffer_.id, 0, jointBuffer_.capacity,
           2, BindingKind::Buffer, drawBuffer_.id, 0, drawBuffer_.capacity,
           3, BindingKind::Buffer, materialBuffer_.id, 0, materialBuffer_.capacity);
}

uint32_t World::pipelineFor(bool doubleSided, bool blend, bool depthWrite) {
  const uint32_t key = (doubleSided ? 1u : 0u) | (blend ? 2u : 0u) | (depthWrite ? 4u : 0u);
  if (pipelines_[key] != 0) return pipelines_[key];

  uint32_t flags = PipelineFlags::DepthTest;
  if (depthWrite) flags |= PipelineFlags::DepthWrite;
  if (blend) flags |= PipelineFlags::AlphaBlend;

  const uint32_t id = newId();
  setup_.emit(Op::CreatePipeline, id, shader_, pipelineLayout_, Topology::TriangleList,
              doubleSided ? CullMode::None : CullMode::Back, flags, static_cast<uint32_t>(sizeof(Vertex)), 5,
              0, VertexFormat::Float32x3, offsetof(Vertex, position),
              1, VertexFormat::Float32x3, offsetof(Vertex, normal),
              2, VertexFormat::Float32x2, offsetof(Vertex, uv),
              3, VertexFormat::Uint16x4, offsetof(Vertex, joints),
              4, VertexFormat::Unorm16x4, offsetof(Vertex, weights));
  pipelines_[key] = id;
  return id;
}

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
  setup_.emit(Op::CreateTexture, id, imageSlot, dataPtr, width, height, format, flags);
  textures_.push_back({id});
  return static_cast<uint32_t>(textures_.size());
}

uint32_t World::addSampler(uint32_t mag, uint32_t min, uint32_t mip, uint32_t addressU, uint32_t addressV) {
  if (mag > FilterMode::Linear || min > FilterMode::Linear || mip > FilterMode::Linear) return 0;
  if (addressU > AddressMode::MirrorRepeat || addressV > AddressMode::MirrorRepeat) return 0;
  const uint32_t id = newId();
  setup_.emit(Op::CreateSampler, id, mag, min, mip, addressU, addressV);
  samplers_.push_back({id});
  return static_cast<uint32_t>(samplers_.size());
}

uint32_t World::addMaterial(const vrm_material_desc& desc) {
  if (desc.alphaMode > VRM_ALPHA_BLEND) return 0;
  if (desc.baseColorTexture > textures_.size() || desc.sampler > samplers_.size()) return 0;

  const bool blend = desc.alphaMode == VRM_ALPHA_BLEND;
  Material material{};
  material.blend = blend;
  material.renderQueueOffset = desc.renderQueueOffset;
  material.pipeline = pipelineFor(desc.doubleSided != 0, blend, !blend || desc.depthWrite != 0);

  const uint32_t texture = desc.baseColorTexture ? textures_[desc.baseColorTexture - 1].gpuId : whiteTexture_;
  const uint32_t sampler = desc.sampler ? samplers_[desc.sampler - 1].gpuId : defaultSampler_;
  material.bindGroup = newId();
  setup_.emit(Op::CreateBindGroup, material.bindGroup, materialLayout_, 2,
              0, BindingKind::Texture, texture, 0, 0,
              1, BindingKind::Sampler, sampler, 0, 0);

  GpuMaterial gpu{};
  std::memcpy(gpu.baseColor, desc.baseColor, sizeof gpu.baseColor);
  gpu.uvRow0[0] = desc.uvTransform[0], gpu.uvRow0[1] = desc.uvTransform[1], gpu.uvRow0[2] = desc.uvTransform[2];
  gpu.uvRow1[0] = desc.uvTransform[3], gpu.uvRow1[1] = desc.uvTransform[4], gpu.uvRow1[2] = desc.uvTransform[5];
  gpu.alphaCutoff = desc.alphaCutoff;
  gpu.alphaMode = desc.alphaMode;

  materials_.push_back(material);
  gpuMaterials_.push_back(gpu);
  materialsDirty_ = true;
  // Handle n refers to materials_[n]; the default material is index 0.
  return static_cast<uint32_t>(materials_.size() - 1);
}

uint32_t World::createAvatar(uint32_t nodeCount, const int32_t* parents, const float* trs) {
  if (nodeCount == 0 || !parents || !trs) return 0;
  Avatar avatar;
  avatar.parents.assign(parents, parents + nodeCount);
  avatar.trs.assign(trs, trs + size_t(nodeCount) * 10);
  avatar.worldMatrices.resize(nodeCount);

  // Order nodes so every parent precedes its children; reject cycles and
  // out-of-range parents.
  std::vector<uint8_t> state(nodeCount, 0);  // 0 new, 1 visiting, 2 done
  std::vector<uint32_t> chain;
  avatar.order.reserve(nodeCount);
  for (uint32_t start = 0; start < nodeCount; ++start) {
    chain.clear();
    uint32_t n = start;
    while (state[n] == 0) {
      state[n] = 1;
      chain.push_back(n);
      const int32_t parent = avatar.parents[n];
      if (parent < 0) break;
      if (static_cast<uint32_t>(parent) >= nodeCount) return 0;
      n = static_cast<uint32_t>(parent);
      if (state[n] == 1) return 0;  // cycle
    }
    for (auto it = chain.rbegin(); it != chain.rend(); ++it) {
      state[*it] = 2;
      avatar.order.push_back(*it);
    }
  }

  avatars_.push_back(std::move(avatar));
  return static_cast<uint32_t>(avatars_.size());
}

bool World::setAvatarTransform(uint32_t avatar, const float* matrix16) {
  if (avatar == 0 || avatar > avatars_.size() || !matrix16) return false;
  std::memcpy(avatars_[avatar - 1].transform.m, matrix16, sizeof(math::Mat4));
  return true;
}

uint32_t World::addSkin(uint32_t avatarHandle, uint32_t jointCount, const uint32_t* jointNodes,
                        const float* inverseBind) {
  if (avatarHandle == 0 || avatarHandle > avatars_.size() || jointCount == 0 || !jointNodes) return 0;
  Avatar& avatar = avatars_[avatarHandle - 1];
  Skin skin;
  skin.jointNodes.assign(jointNodes, jointNodes + jointCount);
  for (uint32_t node : skin.jointNodes) {
    if (node >= avatar.parents.size()) return 0;
  }
  skin.inverseBind.resize(jointCount, math::Mat4::identity());
  if (inverseBind) std::memcpy(skin.inverseBind.data(), inverseBind, size_t(jointCount) * sizeof(math::Mat4));
  avatar.skins.push_back(std::move(skin));
  return static_cast<uint32_t>(avatar.skins.size());
}

uint32_t World::addPrimitive(uint32_t avatarHandle, const vrm_primitive_desc& desc) {
  if (avatarHandle == 0 || avatarHandle > avatars_.size()) return 0;
  Avatar& avatar = avatars_[avatarHandle - 1];
  if (desc.vertexCount == 0 || !desc.positions) return 0;
  if (desc.vertexCount > (0x7fffffffu / sizeof(Vertex))) return 0;
  if (desc.material >= materials_.size()) return 0;
  if (desc.skin > avatar.skins.size()) return 0;
  if (desc.skin == 0 && desc.node >= avatar.parents.size()) return 0;
  if (desc.skin != 0 && (!desc.joints || !desc.weights)) return 0;
  if (desc.indices && desc.indexSize != 2 && desc.indexSize != 4) return 0;

  // Validate indices before allocating anything.
  const uint32_t n = desc.vertexCount;
  if (desc.indices) {
    if (desc.indexCount == 0) return 0;
    for (uint32_t i = 0; i < desc.indexCount; ++i) {
      const uint32_t index = desc.indexSize == 2 ? static_cast<const uint16_t*>(desc.indices)[i]
                                                 : static_cast<const uint32_t*>(desc.indices)[i];
      if (index >= n) return 0;
    }
  }

  const uint32_t jointLimit = desc.skin ? static_cast<uint32_t>(avatar.skins[desc.skin - 1].jointNodes.size()) : 1;
  auto* vertices = static_cast<Vertex*>(stage(n * sizeof(Vertex)));
  if (!vertices) return 0;
  for (uint32_t v = 0; v < n; ++v) {
    Vertex& out = vertices[v];
    std::memcpy(out.position, desc.positions + v * 3, sizeof out.position);
    if (desc.normals) {
      std::memcpy(out.normal, desc.normals + v * 3, sizeof out.normal);
    } else {
      out.normal[0] = 0, out.normal[1] = 1, out.normal[2] = 0;
    }
    if (desc.uvs) {
      std::memcpy(out.uv, desc.uvs + v * 2, sizeof out.uv);
    } else {
      out.uv[0] = out.uv[1] = 0;
    }

    if (!desc.skin) {
      out.joints[0] = out.joints[1] = out.joints[2] = out.joints[3] = 0;
      out.weights[0] = 65535, out.weights[1] = out.weights[2] = out.weights[3] = 0;
      continue;
    }
    // Drop out-of-range joints and negative weights, renormalize the rest
    // to sum to 1, then quantize so the quantized weights also sum to 1.
    float w[4];
    float sum = 0;
    for (int k = 0; k < 4; ++k) {
      const uint16_t joint = desc.joints[v * 4 + k];
      const float weight = desc.weights[v * 4 + k];
      const bool valid = joint < jointLimit && weight > 0.0f && std::isfinite(weight);
      out.joints[k] = valid ? joint : 0;
      w[k] = valid ? weight : 0.0f;
      sum += w[k];
    }
    if (sum <= 0.0f) {
      out.joints[0] = out.joints[1] = out.joints[2] = out.joints[3] = 0;
      out.weights[0] = 65535, out.weights[1] = out.weights[2] = out.weights[3] = 0;
      continue;
    }
    int largest = 0;
    int total = 0;
    for (int k = 0; k < 4; ++k) {
      out.weights[k] = static_cast<uint16_t>(std::lround(w[k] / sum * 65535.0f));
      total += out.weights[k];
      if (w[k] > w[largest]) largest = k;
    }
    out.weights[largest] = static_cast<uint16_t>(out.weights[largest] + (65535 - total));
  }

  Primitive prim{};
  prim.avatar = avatarHandle - 1;
  prim.node = desc.skin ? 0 : desc.node;
  prim.skin = desc.skin;
  prim.material = desc.material;
  prim.vertexBuffer = newId();
  setup_.emit(Op::CreateBuffer, prim.vertexBuffer, BufferUsage::Vertex, n * static_cast<uint32_t>(sizeof(Vertex)),
              CommandStream::ptr(vertices));

  if (desc.indices) {
    const uint32_t bytes = desc.indexCount * desc.indexSize;
    void* indices = stage(align4(bytes));
    if (!indices) return 0;
    std::memset(indices, 0, align4(bytes));
    std::memcpy(indices, desc.indices, bytes);
    prim.indexBuffer = newId();
    prim.indexFormat = desc.indexSize == 2 ? IndexFormat::Uint16 : IndexFormat::Uint32;
    prim.count = desc.indexCount;
    setup_.emit(Op::CreateBuffer, prim.indexBuffer, BufferUsage::Index, align4(bytes), CommandStream::ptr(indices));
  } else {
    prim.count = n;
  }

  primitives_.push_back(prim);
  avatar.primitives.push_back(static_cast<uint32_t>(primitives_.size() - 1));
  return static_cast<uint32_t>(primitives_.size());
}

void World::updateTransforms() {
  for (Avatar& avatar : avatars_) {
    for (uint32_t node : avatar.order) {
      const float* trs = &avatar.trs[size_t(node) * 10];
      const math::Mat4 local = math::compose(trs, trs + 3, trs + 7);
      const int32_t parent = avatar.parents[node];
      const math::Mat4& parentWorld = parent < 0 ? avatar.transform : avatar.worldMatrices[parent];
      math::mul(parentWorld.m, local.m, avatar.worldMatrices[node].m);
    }
  }
}

void World::buildDrawList() {
  jointData_.clear();
  drawList_.clear();
  std::vector<uint32_t> skinOffsets;
  for (Avatar& avatar : avatars_) {
    skinOffsets.assign(avatar.skins.size(), kNone);
    for (uint32_t primIndex : avatar.primitives) {
      const Primitive& prim = primitives_[primIndex];
      uint32_t offset;
      if (prim.skin) {
        uint32_t& skinOffset = skinOffsets[prim.skin - 1];
        if (skinOffset == kNone) {
          // Joint matrix = joint world transform x inverse bind matrix. The
          // mesh node's own transform does not apply to skinned meshes.
          const Skin& skin = avatar.skins[prim.skin - 1];
          skinOffset = static_cast<uint32_t>(jointData_.size() / 16);
          const size_t base = jointData_.size();
          jointData_.resize(base + skin.jointNodes.size() * 16);
          for (size_t j = 0; j < skin.jointNodes.size(); ++j) {
            math::mul(avatar.worldMatrices[skin.jointNodes[j]].m, skin.inverseBind[j].m, &jointData_[base + j * 16]);
          }
        }
        offset = skinOffset;
      } else {
        offset = static_cast<uint32_t>(jointData_.size() / 16);
        jointData_.insert(jointData_.end(), avatar.worldMatrices[prim.node].m, avatar.worldMatrices[prim.node].m + 16);
      }
      drawList_.push_back({primIndex, offset});
    }
  }

  // Opaque and masked first, grouped by pipeline then material to minimise
  // state changes; blended last, by render queue offset, then load order.
  std::stable_sort(drawList_.begin(), drawList_.end(), [this](const DrawItem& a, const DrawItem& b) {
    const Material& ma = materials_[primitives_[a.primitive].material];
    const Material& mb = materials_[primitives_[b.primitive].material];
    if (ma.blend != mb.blend) return !ma.blend;
    if (ma.blend) return ma.renderQueueOffset < mb.renderQueueOffset;
    if (ma.pipeline != mb.pipeline) return ma.pipeline < mb.pipeline;
    return primitives_[a.primitive].material < primitives_[b.primitive].material;
  });

  gpuDraws_.resize(drawList_.size());
  for (size_t i = 0; i < drawList_.size(); ++i) {
    gpuDraws_[i] = {drawList_[i].jointOffset, primitives_[drawList_[i].primitive].material, {0, 0}};
  }
}

void World::frame(float dt, uint32_t width, uint32_t height) {
  releaseStaging();
  cmds_.clear();
  cmds_.append(setup_);
  setup_.clear();
  time_ += dt;

  const float aspect = height > 0 ? static_cast<float>(width) / static_cast<float>(height) : 1.0f;
  const math::Mat4 proj = math::perspective(camera_[6], aspect, camera_[7], camera_[8]);
  const math::Mat4 view = math::lookAt(camera_, camera_ + 3);
  math::mul(proj.m, view.m, viewProj_);
  cmds_.emit(Op::WriteBuffer, frameUniform_, 0, CommandStream::ptr(viewProj_), kFrameUniformBytes);

  updateTransforms();
  buildDrawList();

  bool regroup = false;
  regroup |= ensureCapacity(jointBuffer_, static_cast<uint32_t>(jointData_.size() * sizeof(float)));
  regroup |= ensureCapacity(drawBuffer_, static_cast<uint32_t>(gpuDraws_.size() * sizeof(GpuDraw)));
  if (ensureCapacity(materialBuffer_, static_cast<uint32_t>(gpuMaterials_.size() * sizeof(GpuMaterial)))) {
    regroup = true;
    materialsDirty_ = true;
  }
  if (regroup) createFrameBindGroup();

  if (!jointData_.empty()) {
    cmds_.emit(Op::WriteBuffer, jointBuffer_.id, 0, CommandStream::ptr(jointData_.data()),
               static_cast<uint32_t>(jointData_.size() * sizeof(float)));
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

  cmds_.emit(Op::BeginPass, Target::Surface, PassFlags::ClearColor | PassFlags::ClearDepth,
             CommandStream::f32(clear_[0]), CommandStream::f32(clear_[1]), CommandStream::f32(clear_[2]),
             CommandStream::f32(clear_[3]), CommandStream::f32(1.0f));
  if (!drawList_.empty()) {
    cmds_.emit(Op::SetBindGroup, 0, frameBindGroup_);
    uint32_t pipeline = 0, material = kNone, vertexBuffer = 0, indexBuffer = 0;
    for (uint32_t i = 0; i < drawList_.size(); ++i) {
      const Primitive& prim = primitives_[drawList_[i].primitive];
      const Material& mat = materials_[prim.material];
      if (mat.pipeline != pipeline) {
        pipeline = mat.pipeline;
        cmds_.emit(Op::SetPipeline, pipeline);
      }
      if (prim.material != material) {
        material = prim.material;
        cmds_.emit(Op::SetBindGroup, 1, mat.bindGroup);
      }
      if (prim.vertexBuffer != vertexBuffer) {
        vertexBuffer = prim.vertexBuffer;
        cmds_.emit(Op::SetVertexBuffer, 0, vertexBuffer, 0);
      }
      if (prim.indexBuffer) {
        if (prim.indexBuffer != indexBuffer) {
          indexBuffer = prim.indexBuffer;
          cmds_.emit(Op::SetIndexBuffer, indexBuffer, prim.indexFormat, 0);
        }
        cmds_.emit(Op::DrawIndexed, prim.count, 1, 0, 0, i);
      } else {
        cmds_.emit(Op::Draw, prim.count, 1, 0, i);
      }
    }
  }
  cmds_.emit(Op::EndPass);
}

}  // namespace vrmjs
