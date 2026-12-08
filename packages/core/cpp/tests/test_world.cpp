// Native tests of the core. No framework: each CHECK prints and counts
// failures, and the process exit code reports them.
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <vector>

#include "generated/protocol.h"
#include "linalg.h"
#include "vrmjs/core.h"
#include "world.h"

namespace {

using namespace vrmjs::protocol;
using vrmjs::GpuMaterial;

int failures = 0;

#define CHECK(cond)                                                    \
  do {                                                                 \
    if (!(cond)) {                                                     \
      std::printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);      \
      ++failures;                                                      \
    }                                                                  \
  } while (0)

bool near(float a, float b, float eps = 1e-4f) { return std::fabs(a - b) <= eps; }

struct Counts {
  uint32_t byOp[32] = {};
  bool wellFormed = true;
};

Counts walk(const uint32_t* words, uint32_t count) {
  Counts result;
  uint32_t i = 0;
  while (i < count) {
    const uint32_t op = words[i] & 0xffffu;
    const uint32_t total = words[i] >> 16;
    if (total == 0 || i + total > count || op == 0 || op >= 32) {
      result.wellFormed = false;
      break;
    }
    ++result.byOp[op];
    i += total;
  }
  if (i != count) result.wellFormed = false;
  return result;
}

Counts walk(vrm_world* world) { return walk(vrm_world_commands(world), vrm_world_command_words(world)); }

const float kIdentityTrs[10] = {0, 0, 0, 0, 0, 0, 1, 1, 1, 1};

void testMath() {
  using namespace vrmjs::math;
  // A point on the view axis at the near plane maps to depth 0, at the far plane to depth 1.
  const float eye[3] = {0, 0, 5};
  const float target[3] = {0, 0, 0};
  const Mat4 vp = mul(perspective(1.0f, 1.0f, 1.0f, 10.0f), lookAt(eye, target));
  auto project = [&](float x, float y, float z, float out[3]) {
    float clip[4];
    for (int r = 0; r < 4; ++r) clip[r] = vp.m[r] * x + vp.m[4 + r] * y + vp.m[8 + r] * z + vp.m[12 + r];
    out[0] = clip[0] / clip[3], out[1] = clip[1] / clip[3], out[2] = clip[2] / clip[3];
  };
  float p[3];
  project(0, 0, 4, p);  // 1 unit in front of the eye: near plane
  CHECK(near(p[0], 0) && near(p[1], 0) && near(p[2], 0));
  project(0, 0, -5, p);  // 10 units in front: far plane
  CHECK(near(p[2], 1));
  // +X in world is +X on screen when looking down -Z.
  project(1, 0, 0, p);
  CHECK(p[0] > 0);

  // compose: 90 degrees about Z maps +X to +Y, then scale and translate.
  const float t[3] = {1, 2, 3};
  const float q[4] = {0, 0, std::sin(0.7853982f), std::cos(0.7853982f)};
  const float s[3] = {2, 2, 2};
  const Mat4 m = compose(t, q, s);
  CHECK(near(m.m[0], 0) && near(m.m[1], 2) && near(m.m[12], 1) && near(m.m[14], 3));
}

uint32_t countOp(const vrmjs::World& world, uint32_t op) {
  return walk(world.commands().data(), world.commands().size()).byOp[op];
}

vrm_material_desc whiteMaterial() {
  vrm_material_desc m{};
  m.baseColor[0] = m.baseColor[1] = m.baseColor[2] = m.baseColor[3] = 1;
  m.uvTransform[0] = m.uvTransform[4] = 1;
  return m;
}

void testEmptyWorld() {
  vrm_world* world = vrm_world_create();
  CHECK(world != nullptr);

  vrm_world_frame(world, 1.0f / 60.0f, 800, 600);
  Counts first = walk(world);
  CHECK(first.wellFormed);
  CHECK(first.byOp[Op::CreateShader] == 4);           // render, sky, skinning, palette
  CHECK(first.byOp[Op::CreateBindGroupLayout] == 5);  // frame, material, shadow map, compute, palette
  CHECK(first.byOp[Op::CreatePipelineLayout] == 5);   // main, shadow caster, sky, compute, palette
  CHECK(first.byOp[Op::CreateComputePipeline] == 3);  // morph, skin, palette
  CHECK(first.byOp[Op::CreatePipeline] == 3);         // the default material, its shadow caster, the sky
  CHECK(first.byOp[Op::CreateTexture] == 2);          // white fallback, 1x1 stand-in shadow map
  CHECK(first.byOp[Op::BeginComputePass] == 0);       // nothing to skin
  CHECK(first.byOp[Op::BeginPass] == 1);
  CHECK(first.byOp[Op::DrawIndexed] == 0);
  CHECK(first.byOp[Op::EndPass] == 1);

  vrm_world_frame(world, 1.0f / 60.0f, 800, 600);
  Counts second = walk(world);
  CHECK(second.wellFormed);
  CHECK(second.byOp[Op::CreateShader] == 0);
  CHECK(second.byOp[Op::CreateBuffer] == 0);
  CHECK(second.byOp[Op::CreateBindGroup] == 0);
  CHECK(second.byOp[Op::BeginPass] == 1);

  vrm_world_frame(world, 0.0f, 0, 0);
  CHECK(walk(world).wellFormed);
  vrm_world_destroy(world);
  vrm_world_destroy(nullptr);
}

void testValidation() {
  vrm_world* world = vrm_world_create();
  // Cycle: 0 -> 1 -> 0.
  const int32_t cyclic[2] = {1, 0};
  float trs[20];
  for (int i = 0; i < 20; ++i) trs[i] = kIdentityTrs[i % 10];
  CHECK(vrm_avatar_create(world, 2, cyclic, trs) == 0);
  const int32_t outOfRange[2] = {-1, 5};
  CHECK(vrm_avatar_create(world, 2, outOfRange, trs) == 0);

  const int32_t parents[2] = {-1, 0};
  const uint32_t avatar = vrm_avatar_create(world, 2, parents, trs);
  CHECK(avatar == 1);
  const uint32_t badJoint = 7;
  CHECK(vrm_avatar_add_skin(world, avatar, 1, &badJoint, nullptr) == 0);

  const float positions[9] = {0, 0, 0, 1, 0, 0, 0, 1, 0};
  const uint16_t badIndices[3] = {0, 1, 3};
  vrm_primitive_desc desc{};
  desc.node = 0;
  desc.vertexCount = 3;
  desc.positions = positions;
  desc.indexCount = 3;
  desc.indices = badIndices;
  desc.indexSize = 2;
  CHECK(vrm_avatar_add_primitive(world, avatar, &desc) == 0);
  desc.material = 99;
  desc.indices = nullptr;
  CHECK(vrm_avatar_add_primitive(world, avatar, &desc) == 0);
  desc.material = 0;
  desc.node = 2;
  CHECK(vrm_avatar_add_primitive(world, avatar, &desc) == 0);

  // Humanoid: hips is required, nodes must exist and be unique.
  int32_t bones[VRM_HUMAN_BONE_COUNT];
  for (int32_t& b : bones) b = -1;
  CHECK(vrm_avatar_set_humanoid(world, avatar, bones) == 0);
  bones[0] = 0;
  bones[1] = 0;
  CHECK(vrm_avatar_set_humanoid(world, avatar, bones) == 0);
  bones[1] = 9;
  CHECK(vrm_avatar_set_humanoid(world, avatar, bones) == 0);
  bones[1] = 1;
  CHECK(vrm_avatar_set_humanoid(world, avatar, bones) == 1);
  CHECK(vrm_avatar_pose(world, avatar) != nullptr);
  CHECK(vrm_avatar_pose(world, 5) == nullptr);
  vrm_world_destroy(world);
}

void testSkinnedAvatar() {
  vrmjs::World world;

  // Root at the origin, child joint 1 unit up. The skin's inverse bind
  // matrices undo the bind pose, so in bind pose every joint matrix is the
  // identity; moving the avatar moves every joint matrix with it.
  const int32_t parents[3] = {-1, 0, 1};
  const float trs[30] = {
      0, 0, 0, 0, 0, 0, 1, 1, 1, 1,  //
      0, 0, 0, 0, 0, 0, 1, 1, 1, 1,  //
      0, 1, 0, 0, 0, 0, 1, 1, 1, 1,  //
  };
  const uint32_t avatar = world.createAvatar(3, parents, trs);
  CHECK(avatar == 1);
  const uint32_t joints[2] = {1, 2};
  float inverseBind[32] = {};
  for (int j = 0; j < 2; ++j) {
    float* m = inverseBind + j * 16;
    m[0] = m[5] = m[10] = m[15] = 1;
  }
  inverseBind[16 + 13] = -1;  // joint 2 sits at y = 1
  const uint32_t skin = world.addSkin(avatar, 2, joints, inverseBind);
  CHECK(skin == 1);

  vrm_material_desc blended = whiteMaterial();
  blended.alphaMode = VRM_ALPHA_BLEND;
  const uint32_t blendMaterial = world.addMaterial(blended);
  CHECK(blendMaterial == 1);

  const float positions[9] = {0, 0, 0, 1, 0, 0, 0, 1, 0};
  const uint16_t jointIdx[12] = {0, 1, 0, 0, 1, 0, 0, 0, 9, 0, 0, 0};  // vertex 2 references joint 9 (invalid)
  const float weights[12] = {0.5f, 0.5f, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0};
  const uint16_t indices[3] = {0, 1, 2};
  vrm_primitive_desc desc{};
  desc.skin = skin;
  desc.material = blendMaterial;
  desc.vertexCount = 3;
  desc.positions = positions;
  desc.joints = jointIdx;
  desc.weights = weights;
  desc.indexCount = 3;
  desc.indices = indices;
  desc.indexSize = 2;
  CHECK(world.addPrimitive(avatar, desc) == 1);  // blended, added first
  desc.material = 0;
  CHECK(world.addPrimitive(avatar, desc) == 2);  // opaque default material

  world.frame(1.0f / 60.0f, 640, 480);
  CHECK(world.vertexHighWater() == 6);  // output vertices are laid out per frame
  Counts counts = walk(world.commands().data(), world.commands().size());
  CHECK(counts.wellFormed);
  CHECK(counts.byOp[Op::DrawIndexed] == 2);
  CHECK(counts.byOp[Op::BeginComputePass] == 1);
  CHECK(counts.byOp[Op::Dispatch] == 2);  // palette + skin: no morph targets
  CHECK(world.lastDrawCount() == 2);
  // Both primitives share one skin, so its two joint worlds (4 packed
  // columns of 3; the GPU applies the inverse binds) are written once:
  // joint 2 sits at y = 1.
  CHECK(world.jointWorlds().size() == 24);
  for (int i = 0; i < 24; ++i) {
    CHECK(near(world.jointWorlds()[i], i == 12 + 10 ? 1.0f : (i % 12) % 4 == 0 && i % 12 < 9 ? 1.0f : 0.0f));
  }

  // The opaque draw must come first even though it was added second: find
  // the pipelines in draw order (the opaque one was created first). Both
  // materials bind no textures, so they share one bind group.
  {
    const uint32_t* w = world.commands().data();
    std::vector<uint32_t> materialGroups, pipelines;
    std::vector<uint32_t> baseVertices;
    for (uint32_t i = 0; i < world.commands().size(); i += w[i] >> 16) {
      if ((w[i] & 0xffff) == Op::SetBindGroup && w[i + 1] == 1) materialGroups.push_back(w[i + 2]);
      if ((w[i] & 0xffff) == Op::SetPipeline) pipelines.push_back(w[i + 1]);
      if ((w[i] & 0xffff) == Op::DrawIndexed) baseVertices.push_back(w[i + 4]);
    }
    CHECK(materialGroups.size() == 1);
    CHECK(pipelines.size() == 4);  // palette, skin, opaque, blended
    if (pipelines.size() == 4) CHECK(pipelines[2] < pipelines[3]);
    CHECK(baseVertices.size() == 2);
    // Vertices are pulled through the draw record, not the base vertex.
    if (baseVertices.size() == 2) CHECK(baseVertices[0] == 0 && baseVertices[1] == 0);
  }
  // Same geometry, different materials: one shared mesh, two output ranges.
  CHECK(world.meshCount() == 1);
  CHECK(world.sourceVertexHighWater() == 3);

  // Moving the avatar moves every joint matrix by the same transform.
  float moved[16] = {1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1};
  CHECK(world.setAvatarTransform(avatar, moved));
  world.frame(1.0f / 60.0f, 640, 480);
  CHECK(near(world.jointWorlds()[9], 5) && near(world.jointWorlds()[12 + 9], 5));
  CHECK(countOp(world, Op::CreateBuffer) == 0);
  CHECK(countOp(world, Op::CreateBindGroup) == 0);
}

void testBufferGrowth() {
  vrmjs::World world;
  // Enough single-node primitives to outgrow the initial palette and draw buffers.
  const int32_t parent = -1;
  const uint32_t avatar = world.createAvatar(1, &parent, kIdentityTrs);
  const float positions[9] = {0, 0, 0, 1, 0, 0, 0, 1, 0};
  vrm_primitive_desc desc{};
  desc.vertexCount = 3;
  desc.positions = positions;
  for (int i = 0; i < 300; ++i) CHECK(world.addPrimitive(avatar, desc) != 0);
  world.frame(0.0f, 100, 100);
  Counts counts = walk(world.commands().data(), world.commands().size());
  CHECK(counts.wellFormed);
  // One avatar, one material: the 300 primitives merge into one draw.
  CHECK(counts.byOp[Op::DrawIndexed] == 1);
  CHECK(world.lastDrawCount() == 1 && world.lastDrawCallCount() == 1);
  CHECK(world.mergedIndexListCount() == 1);
  {
    const uint32_t* w = world.commands().data();
    for (uint32_t i = 0; i < world.commands().size(); i += w[i] >> 16) {
      if ((w[i] & 0xffff) == Op::DrawIndexed) CHECK(w[i + 1] == 900 && w[i + 2] == 1);
    }
  }
  CHECK(counts.byOp[Op::Destroy] >= 2);  // old palette + draw buffers
  CHECK(world.jointWorlds().size() == 300 * 12);
  world.frame(0.0f, 100, 100);
  counts = walk(world.commands().data(), world.commands().size());
  CHECK(counts.byOp[Op::Destroy] == 0 && counts.byOp[Op::CreateBuffer] == 0);

  // Unmerged: one mesh, one material, a single draw of 300 instances.
  world.setMerging(false);
  world.frame(0.0f, 100, 100);
  CHECK(world.lastDrawCount() == 300 && world.lastDrawCallCount() == 1);
  CHECK(world.mergedIndexListCount() == 0);
  {
    const uint32_t* w = world.commands().data();
    for (uint32_t i = 0; i < world.commands().size(); i += w[i] >> 16) {
      if ((w[i] & 0xffff) == Op::DrawIndexed) CHECK(w[i + 2] == 300 && w[i + 5] == 0);
    }
  }
  world.setMerging(true);

  // All 300 share one mesh.
  CHECK(world.meshCount() == 1);
  CHECK(world.sourceVertexHighWater() == 3);

  // Growing the vertex arenas past their initial capacity copies the
  // preserved source buffer into the new one.
  std::vector<float> big(5000 * 3, 0.0f);
  desc.vertexCount = 5000;
  desc.positions = big.data();
  CHECK(world.addPrimitive(avatar, desc) != 0);
  world.frame(0.0f, 100, 100);
  CHECK(countOp(world, Op::CopyBuffer) >= 1);
  CHECK(world.meshCount() == 2);
}

// Builds a two-bone humanoid: hips at y = 1 under a root rotated 90 degrees
// about Y, and a spine 0.5 above the hips.
uint32_t makeHumanoid(vrmjs::World& world) {
  const float s = std::sqrt(0.5f);
  const int32_t parents[3] = {-1, 0, 1};
  const float trs[30] = {
      0, 0, 0, 0, s, 0, s, 1, 1, 1,    // root, rotated
      0, 1, 0, 0, -s, 0, s, 1, 1, 1,   // hips, undoes the root rotation
      0, 0.5f, 0, 0, 0, 0, 1, 1, 1, 1,  // spine
  };
  const uint32_t avatar = world.createAvatar(3, parents, trs);
  int32_t bones[VRM_HUMAN_BONE_COUNT];
  for (int32_t& b : bones) b = -1;
  bones[0] = 1;
  bones[1] = 2;  // spine
  CHECK(world.setHumanoid(avatar, bones));
  return avatar;
}

void testHumanoid() {
  vrmjs::World world;
  const uint32_t avatar = makeHumanoid(world);
  float* pose = world.pose(avatar);
  CHECK(pose != nullptr);
  // The rest hips position is in avatar space.
  CHECK(near(pose[VRM_HUMAN_BONE_COUNT * 4 + 1], 1));

  // Identity pose: rest pose reproduced.
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 2).m[13], 1.5f));
  CHECK(near(world.nodeWorld(avatar, 2).m[0], 1) && near(world.nodeWorld(avatar, 2).m[10], 1));

  // Rotating the normalized spine 90 degrees about avatar-space Z tips the
  // spine's +Y axis over to -X in avatar space, regardless of the rotated
  // root above it.
  const float h = std::sqrt(0.5f);
  float* spine = pose + 4;
  spine[0] = 0, spine[1] = 0, spine[2] = h, spine[3] = h;
  // Move the hips in avatar space.
  pose[VRM_HUMAN_BONE_COUNT * 4 + 0] = 2;
  world.frame(0, 100, 100);
  const vrmjs::math::Mat4& m = world.nodeWorld(avatar, 2);
  CHECK(near(m.m[4], -1) && near(m.m[5], 0) && near(m.m[6], 0));  // spine +Y axis
  CHECK(near(world.nodeWorld(avatar, 1).m[12], 2) && near(world.nodeWorld(avatar, 1).m[13], 1));

  // Disabled: the node transforms are left alone (here, as last posed).
  world.setHumanoidEnabled(avatar, false);
  pose[VRM_HUMAN_BONE_COUNT * 4 + 0] = 7;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 1).m[12], 2));
  world.nodeTrs(avatar)[10 + 0] = world.nodeTrs(avatar)[10 + 2] = 0;  // hips local xz (root frame is rotated)
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 1).m[12], 0));
}

void testMorphsAndExpressions() {
  vrmjs::World world;
  const int32_t parent = -1;
  const uint32_t avatar = world.createAvatar(1, &parent, kIdentityTrs);
  const uint32_t material = world.addMaterial(whiteMaterial());

  // Two targets over 3 vertices: target 0 moves vertex 1 only, target 1
  // moves all three (and is dense in normals).
  const float positions[9] = {0, 0, 0, 1, 0, 0, 0, 1, 0};
  float morphPositions[18] = {};
  morphPositions[3 + 1] = 0.5f;
  for (int v = 0; v < 3; ++v) morphPositions[9 + v * 3 + 2] = 1.0f;
  vrm_primitive_desc desc{};
  desc.material = material;
  desc.vertexCount = 3;
  desc.positions = positions;
  desc.morphTargetCount = 2;
  desc.morphPositions = morphPositions;
  CHECK(world.addPrimitive(avatar, desc) == 1);
  CHECK(world.addPrimitive(avatar, desc) == 2);  // same node: shares weights

  // Expressions: "happy" drives target 0; "blink" is binary, drives
  // target 1, and is blocked by "happy"; "aa" (mouth) is blended away by
  // "happy" at half weight.
  const uint32_t bind0[2] = {0, 0};
  const uint32_t bind1[2] = {0, 1};
  const uint32_t bindBad[2] = {5, 0};  // node without morphs: dropped
  const float one = 1.0f;
  vrm_expression_desc happy{};
  happy.overrideBlink = VRM_OVERRIDE_BLOCK;
  happy.overrideMouth = VRM_OVERRIDE_BLEND;
  happy.morphBindCount = 1;
  happy.morphBindTargets = bind0;
  happy.morphBindWeights = &one;
  const float red[4] = {1, 0, 0, 1};
  const uint32_t colorType = VRM_COLOR_BIND_COLOR;
  happy.colorBindCount = 1;
  happy.colorBindMaterials = &material;
  happy.colorBindTypes = &colorType;
  happy.colorBindValues = red;
  const float scaleOffset[4] = {2, 1, 0.5f, 0};
  happy.uvBindCount = 1;
  happy.uvBindMaterials = &material;
  happy.uvBindScaleOffset = scaleOffset;
  CHECK(world.addExpression(avatar, happy) == 1);

  vrm_expression_desc blink{};
  blink.group = VRM_EXPRESSION_GROUP_BLINK;
  blink.isBinary = 1;
  blink.morphBindCount = 1;
  blink.morphBindTargets = bind1;
  blink.morphBindWeights = &one;
  CHECK(world.addExpression(avatar, blink) == 2);

  vrm_expression_desc aa{};
  aa.group = VRM_EXPRESSION_GROUP_MOUTH;
  aa.morphBindCount = 1;
  aa.morphBindTargets = bindBad;
  aa.morphBindWeights = &one;
  CHECK(world.addExpression(avatar, aa) == 3);
  vrm_expression_desc invalid{};
  invalid.group = 9;
  CHECK(world.addExpression(avatar, invalid) == 0);

  float* weights = world.expressionWeights(avatar);
  CHECK(weights != nullptr);

  // Nothing active: no morph dispatch, no clears.
  world.frame(0, 100, 100);
  CHECK(world.lastActiveTargetCount() == 0);
  CHECK(countOp(world, Op::Dispatch) == 2);  // palette + skin
  CHECK(countOp(world, Op::ClearBuffer) == 0);

  // Blink at 0.4 snaps to 0; at 0.6 snaps to 1.
  weights[1] = 0.4f;
  world.frame(0, 100, 100);
  CHECK(near(world.morphWeight(avatar, 0, 1), 0));
  weights[1] = 0.6f;
  world.frame(0, 100, 100);
  CHECK(near(world.morphWeight(avatar, 0, 1), 1));
  CHECK(world.lastActiveTargetCount() == 2);  // one target, two primitives
  CHECK(countOp(world, Op::Dispatch) == 3);
  CHECK(countOp(world, Op::ClearBuffer) == 2);

  // Happy at 0.5 blocks blink entirely and tints the material halfway.
  weights[0] = 0.5f;
  world.frame(0, 100, 100);
  CHECK(near(world.morphWeight(avatar, 0, 0), 0.5f));
  CHECK(near(world.morphWeight(avatar, 0, 1), 0));
  const GpuMaterial& gpu = world.gpuMaterial(material);
  CHECK(near(gpu.baseColor[0], 1) && near(gpu.baseColor[1], 0.5f) && near(gpu.baseColor[3], 1));
  CHECK(near(gpu.uv[0][0], 1.5f) && near(gpu.uv[0][2], 0.25f) && near(gpu.uv[1][1], 1));
  CHECK(near(gpu.uv[VRM_TEXTURE_SHADE * 2][0], 1.5f) && near(gpu.uv[VRM_TEXTURE_MATCAP * 2][0], 1));

  // A base weight adds under the expressions.
  CHECK(world.setMorphWeight(avatar, 0, 1, 0.25f));
  CHECK(!world.setMorphWeight(avatar, 0, 2, 0.25f));
  world.frame(0, 100, 100);
  CHECK(near(world.morphWeight(avatar, 0, 1), 0.25f));

  // Everything off: the accumulators written last frame are cleared once more.
  weights[0] = weights[1] = 0;
  CHECK(world.setMorphWeight(avatar, 0, 1, 0));
  world.frame(0, 100, 100);
  CHECK(world.lastActiveTargetCount() == 0);
  CHECK(countOp(world, Op::ClearBuffer) == 2);
  CHECK(near(world.gpuMaterial(material).baseColor[1], 1));
  world.frame(0, 100, 100);
  CHECK(countOp(world, Op::ClearBuffer) == 0);
  CHECK(countOp(world, Op::WriteBuffer) == 3);  // frame, params, joint worlds (draws are unchanged)
}

void testMaterials() {
  vrmjs::World world;
  const int32_t parent = -1;
  const float positions[9] = {0, 0, 0, 1, 0, 0, 0, 1, 0};
  const float normals[9] = {0, 0, 1, 0, 0, 1, 0, 0, 1};

  // Validation.
  vrm_material_desc bad = whiteMaterial();
  bad.shading = 7;
  CHECK(world.addMaterial(bad) == 0);
  bad = whiteMaterial();
  bad.outlineMode = 5;
  CHECK(world.addMaterial(bad) == 0);
  bad = whiteMaterial();
  bad.shader = 3;
  CHECK(world.addMaterial(bad) == 0);
  bad = whiteMaterial();
  bad.textures[VRM_TEXTURE_MATCAP] = 9;
  CHECK(world.addMaterial(bad) == 0);

  // An outlined MToon material draws twice; a zero width does not outline.
  vrm_material_desc toon = whiteMaterial();
  toon.shading = VRM_SHADING_MTOON;
  toon.outlineMode = VRM_OUTLINE_WORLD;
  toon.outlineWidth = 0.01f;
  toon.shadeColor[0] = 0.5f;
  toon.shadingShift = -0.1f;
  const uint32_t outlined = world.addMaterial(toon);
  toon.outlineWidth = 0;
  const uint32_t plain = world.addMaterial(toon);
  CHECK(outlined != 0 && plain != 0);
  // Unset slot transforms default to identity; texture bits follow bindings.
  const GpuMaterial& g = world.gpuMaterial(outlined);
  CHECK(near(g.uv[VRM_TEXTURE_SHADE * 2][0], 1) && near(g.uv[VRM_TEXTURE_SHADE * 2 + 1][1], 1));
  CHECK(g.flags[1] == VRM_SHADING_MTOON && (g.flags[3] & 0x1ffu) == 0);
  CHECK(near(g.shadeColor[0], 0.5f) && near(g.shadeColor[3], -0.1f));

  vrm_primitive_desc desc{};
  desc.vertexCount = 3;
  desc.positions = positions;
  desc.normals = normals;
  const uint32_t avatar = world.createAvatar(1, &parent, kIdentityTrs);
  desc.material = outlined;
  CHECK(world.addPrimitive(avatar, desc) == 1);
  desc.material = plain;
  CHECK(world.addPrimitive(avatar, desc) == 2);
  world.frame(0, 100, 100);
  CHECK(world.lastDrawCount() == 3);
  CHECK(world.lastOutlineCount() == 1);
  // The two surfaces share mesh, pipeline and bind group: one instanced
  // draw (each instance reads its own material record), then the outline.
  CHECK(countOp(world, Op::DrawIndexed) == 2);
  CHECK(world.lastDrawCallCount() == 2);
  // Surface pipelines for both materials are shared; the outline has its own.
  CHECK(countOp(world, Op::SetPipeline) == 4);  // palette + skin + surface + outline

  // Custom shaders: a hook replaces its default, the rest stay.
  const char hooks[] = "fn shadingHook(s: Surface, dotNL: f32, shift: f32, toony: f32) -> f32 { return 1.0; }";
  const std::string composed = vrmjs::composeShader(hooks, sizeof hooks - 1);
  CHECK(composed.find("return linearstep(-1.0 + toony") == std::string::npos);
  CHECK(composed.find("fn rimHook(") != std::string::npos);
  CHECK(composed.find(hooks) != std::string::npos);
  CHECK(vrmjs::composeShader("fn shadingHookX() {}", 20).find("return linearstep(-1.0 + toony") != std::string::npos);
  const uint32_t shader = world.createShader(hooks, sizeof hooks - 1);
  CHECK(shader == 1);
  CHECK(world.setMaterialShader(plain, shader));
  CHECK(!world.setMaterialShader(plain, 5));
  world.frame(0, 100, 100);
  CHECK(countOp(world, Op::CreateShader) == 1);
  CHECK(countOp(world, Op::SetPipeline) == 5);

  // Colours: set directly, and blended by expressions from the new value.
  const float red[4] = {1, 0, 0, 1};
  world.setMaterialColor(outlined, VRM_COLOR_BIND_OUTLINE, red);
  CHECK(near(world.gpuMaterial(outlined).outlineColor[0], 1));
  const uint32_t colorMaterial = outlined;
  const uint32_t rimType = VRM_COLOR_BIND_RIM;
  const float green[4] = {0, 1, 0, 0};
  vrm_expression_desc e{};
  e.colorBindCount = 1;
  e.colorBindMaterials = &colorMaterial;
  e.colorBindTypes = &rimType;
  e.colorBindValues = green;
  CHECK(world.addExpression(avatar, e) == 1);
  world.expressionWeights(avatar)[0] = 0.5f;
  world.frame(0, 100, 100);
  CHECK(near(world.gpuMaterial(outlined).rimColor[1], 0.5f));
  CHECK(near(world.gpuMaterial(outlined).rimColor[3], 0));  // packed parameter untouched
}

void testRemoval() {
  vrmjs::World world;
  const int32_t parent = -1;
  const float positions[9] = {0, 0, 0, 1, 0, 0, 0, 1, 0};
  vrm_primitive_desc desc{};
  desc.vertexCount = 3;
  desc.positions = positions;

  const uint32_t first = world.createAvatar(1, &parent, kIdentityTrs);
  CHECK(world.addPrimitive(first, desc) == 1);
  const uint32_t second = world.createAvatar(1, &parent, kIdentityTrs);
  CHECK(world.addPrimitive(second, desc) == 1);
  world.frame(0, 100, 100);
  CHECK(world.lastDrawCount() == 2);

  world.destroyAvatar(first);
  world.destroyAvatar(first);  // no-op
  CHECK(world.nodeTrs(first) == nullptr);
  world.frame(0, 100, 100);
  CHECK(world.lastDrawCount() == 1);

  // The handle and the freed vertex range are reused.
  const uint32_t third = world.createAvatar(1, &parent, kIdentityTrs);
  CHECK(third == first);
  CHECK(world.addPrimitive(third, desc) == 1);
  CHECK(world.vertexHighWater() == 6);

  // Materials, textures and samplers: handles are recycled after removal.
  const uint32_t pixel = 0xffffffffu;
  const uint32_t texture = world.addTexture(0, &pixel, 1, 1, TextureFormat::Rgba8Unorm, 0);
  CHECK(texture == 1);
  vrm_material_desc m = whiteMaterial();
  m.baseColorTexture = texture;
  const uint32_t material = world.addMaterial(m);
  CHECK(material == 1);
  world.removeMaterial(material);
  world.removeTexture(texture);
  m.baseColorTexture = texture;
  CHECK(world.addMaterial(m) == 0);  // removed texture
  CHECK(world.addTexture(0, &pixel, 1, 1, TextureFormat::Rgba8Unorm, 0) == texture);
  CHECK(world.addMaterial(m) == material);
  world.frame(0, 100, 100);
  CHECK(walk(world.commands().data(), world.commands().size()).wellFormed);
}


// A horizontal bone: root (node 0) -> joint (node 1) at y = 1 -> tail (node 2)
// one unit along +X. Optional collider on node 0.
struct SpringRig {
  vrmjs::World world;
  uint32_t avatar = 0;
  uint32_t spring = 0;

  explicit SpringRig(float gravity, float stiffness, float drag, int32_t center = -1,
                     const vrm_spring_collider_desc* collider = nullptr, float hitRadius = 0) {
    const int32_t parents[3] = {-1, 0, 1};
    const float trs[30] = {
        0, 0, 0, 0, 0, 0, 1, 1, 1, 1,  //
        0, 1, 0, 0, 0, 0, 1, 1, 1, 1,  //
        1, 0, 0, 0, 0, 0, 1, 1, 1, 1,  //
    };
    avatar = world.createAvatar(3, parents, trs);
    uint32_t colliderHandle = 0;
    if (collider) colliderHandle = world.addSpringCollider(avatar, *collider);
    const uint32_t nodes[2] = {1, 2};
    float params[16] = {};
    params[0] = hitRadius, params[1] = stiffness, params[2] = gravity, params[3] = drag;
    params[4] = 0, params[5] = -1, params[6] = 0;
    vrm_spring_desc desc{};
    desc.jointCount = 2;
    desc.jointNodes = nodes;
    desc.jointParams = params;
    desc.colliderCount = colliderHandle ? 1 : 0;
    desc.colliders = &colliderHandle;
    desc.center = center;
    spring = world.addSpring(avatar, desc);
  }

  void run(int frames, float dt = 1.0f / 60.0f) {
    for (int i = 0; i < frames; ++i) world.frame(dt, 64, 64);
  }
  // Tail position (node 2) in world space.
  void tail(float out[3]) const {
    const vrmjs::math::Mat4& m = world.nodeWorld(avatar, 2);
    out[0] = m.m[12], out[1] = m.m[13], out[2] = m.m[14];
  }
};

float distance3(const float* a, const float* b) {
  return std::sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]) + (a[2] - b[2]) * (a[2] - b[2]));
}

// Cloth links: two chains hanging side by side, pulled apart.
void testSpringLinks() {
  const auto spread = [](bool linked, float stiffness, bool longer) {
    vrmjs::World world;
    // Node 0 the root; 1-2-3 a chain hanging down at x = -0.05; 4-5-6 one at x = +0.05.
    const int32_t parents[7] = {-1, 0, 1, 2, 0, 4, 5};
    const float trs[70] = {
        0,      0,    0, 0, 0, 0, 1, 1, 1, 1,  //
        -0.05f, 1,    0, 0, 0, 0, 1, 1, 1, 1,  //
        0,      -0.2f, 0, 0, 0, 0, 1, 1, 1, 1,  //
        0,      -0.2f, 0, 0, 0, 0, 1, 1, 1, 1,  //
        0.05f,  1,    0, 0, 0, 0, 1, 1, 1, 1,  //
        0,      -0.2f, 0, 0, 0, 0, 1, 1, 1, 1,  //
        0,      -0.2f, 0, 0, 0, 0, 1, 1, 1, 1,  //
    };
    const uint32_t avatar = world.createAvatar(7, parents, trs);
    uint32_t handles[2];
    for (int chain = 0; chain < 2; ++chain) {
      const uint32_t nodes[3] = {uint32_t(1 + chain * 3), uint32_t(2 + chain * 3), uint32_t(3 + chain * 3)};
      float params[24] = {};
      for (int j = 0; j < 3; ++j) {
        // No stiffness, a pull sideways (the two chains away from each other), heavy drag.
        params[j * 8 + 2] = 1.0f, params[j * 8 + 3] = 0.6f;
        params[j * 8 + 4] = chain == 0 ? -1.0f : 1.0f;
      }
      vrm_spring_desc desc{};
      desc.jointCount = 3;
      desc.jointNodes = nodes;
      desc.jointParams = params;
      desc.center = -1;
      handles[chain] = world.addSpring(avatar, desc);
      CHECK(handles[chain] == uint32_t(chain + 1));
    }
    if (linked) {
      CHECK(!world.linkSprings(avatar, 1, 1, 1));   // with itself
      CHECK(!world.linkSprings(avatar, 1, 3, 1));   // no such spring
      CHECK(!world.linkSprings(avatar, 1, 2, -1));  // no stiffness
      CHECK(!world.linkSprings(avatar, 1, 2, NAN));
      CHECK(world.linkSprings(avatar, 1, 2, stiffness));
    }
    for (int i = 0; i < (longer ? 600 : 240); ++i) world.frame(1.0f / 60.0f, 64, 64);
    const vrmjs::math::Mat4& a = world.nodeWorld(avatar, 3);
    const vrmjs::math::Mat4& b = world.nodeWorld(avatar, 6);
    CHECK(std::isfinite(a.m[12]) && std::isfinite(b.m[12]));
    // Bones keep their length whatever the links do.
    const vrmjs::math::Mat4& mid = world.nodeWorld(avatar, 2);
    CHECK(std::fabs(distance3(&a.m[12], &mid.m[12]) - 0.2f) < 1e-3f);
    return b.m[12] - a.m[12];
  };
  const float free = spread(false, 1, false);
  const float tied = spread(true, 1, false);
  const float loose = spread(true, 0.2f, false);
  // Free, the chains swing out to the sides: their ends are about their own length apart each way.
  CHECK(free > 0.7f);
  // Tied, they stay about as far apart as they hang (0.1).
  CHECK(tied < 0.2f);
  CHECK(tied > 0.09f);
  // A soft link gives more, a stiff one less; both hold.
  CHECK(loose > tied && loose < free * 0.6f);
  // And it is stable over time.
  CHECK(std::fabs(spread(true, 1, true) - tied) < 0.02f);

  // Untied again, they swing free.
  {
    SpringRig rig(1, 0, 0.4f);
    CHECK(!rig.world.linkSprings(rig.avatar, 1, 2, 1));
    rig.world.clearSpringLinks(rig.avatar);
    rig.world.clearSpringLinks(999);  // no such avatar: nothing happens
  }
}

void testSpringLod() {
  // Pinned levels. Gravity with full drag (no inertia), so each step moves
  // the tail and skipped frames do not.
  {
    SpringRig rig(2, 0, 1.0f);
    rig.world.setAvatarSpringLod(rig.avatar, VRM_SPRING_LOD_HALF);
    rig.run(1);
    float last[3];
    std::memcpy(last, rig.world.springTail(rig.avatar, 0), sizeof last);
    int moved = 0;
    for (int i = 0; i < 8; ++i) {
      rig.run(1);
      const float* now = rig.world.springTail(rig.avatar, 0);
      if (distance3(now, last) > 1e-6f) ++moved;
      std::memcpy(last, now, sizeof last);
    }
    CHECK(moved == 4);  // every other frame
    CHECK(rig.world.avatarSpringLod(rig.avatar) == VRM_SPRING_LOD_HALF);
    // Banked steps still get there: the bone hangs down.
    rig.run(600);
    float t[3];
    rig.tail(t);
    CHECK(near(t[0], 0, 0.02f) && near(t[1], 0, 0.02f));

    // Frozen: the simulation stops, the joint keeps its rotation and
    // follows the avatar rigidly.
    rig.world.setAvatarSpringLod(rig.avatar, VRM_SPRING_LOD_FROZEN);
    rig.run(1);
    float before[3];
    std::memcpy(before, rig.world.springTail(rig.avatar, 0), sizeof before);
    const float moveBy[16] = {1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1};
    rig.world.setAvatarTransform(rig.avatar, moveBy);
    rig.run(10);
    const float* sim = rig.world.springTail(rig.avatar, 0);
    CHECK(distance3(sim, before) < 1e-6f);
    rig.tail(t);
    CHECK(near(t[0], 5, 0.02f) && near(t[1], 0, 0.02f));
    CHECK(rig.world.avatarSpringLod(rig.avatar) == VRM_SPRING_LOD_FROZEN);

    // Back to full rate: the joints settle against the pose (no snap from
    // the stale tail), then simulate every frame.
    rig.world.setAvatarSpringLod(rig.avatar, VRM_SPRING_LOD_FULL);
    rig.run(1);
    rig.tail(t);
    // Near the rest pose at the new place (one gravity step of 0.03 m), not hanging.
    CHECK(near(t[0], 6, 0.05f) && near(t[1], 1, 0.05f));
  }

  // Reduced rates track the full-rate swing: banked steps scale drag and
  // forces by the frames they cover. (Without the force scaling, half rate
  // drifted 0.53 m here.)
  for (const auto& [level, limit] : {std::pair{VRM_SPRING_LOD_HALF, 0.15f}, std::pair{VRM_SPRING_LOD_QUARTER, 0.3f}}) {
    float full[3], reduced[3];
    SpringRig a(2, 0.2f, 0.15f), b(2, 0.2f, 0.15f);
    b.world.setAvatarSpringLod(b.avatar, level);
    float worst = 0;
    for (int f = 0; f < 120; ++f) {  // 2 s of a 1 m bone swinging down from horizontal
      a.run(1), b.run(1);
      a.tail(full), b.tail(reduced);
      worst = std::max(worst, distance3(full, reduced));
    }
    std::printf("spring LOD %d: worst deviation from full rate over 2 s: %.3f m on a 1 m bone\n", level, worst);
    CHECK(worst < limit);
  }

  // Automatic levels from on-screen size.
  {
    SpringRig rig(2, 0, 1.0f);
    const float positions[6] = {0, 0, 0, 0, 2, 0};  // reaches 2 m from the origin
    vrm_primitive_desc desc{};
    desc.vertexCount = 2;
    desc.positions = positions;
    CHECK(rig.world.addPrimitive(rig.avatar, desc) == 1);
    vrm_spring_lod_desc lod{1, {0.25f, 0.1f, 0.03f}, 1};
    CHECK(rig.world.setSpringLod(lod));
    auto levelAt = [&](float z, float lookZ) {
      const float camera[9] = {0, 0, z, 0, 0, lookZ, 0.5235988f, 0.1f, 2000};  // 30 degree fov
      rig.world.setCamera(camera);
      rig.run(1);
      return rig.world.avatarSpringLod(rig.avatar);
    };
    // No humanoid: the bound is a 2 m sphere around the avatar origin.
    // size = 2 / distance / tan(15 deg)
    CHECK(levelAt(10, 0) == VRM_SPRING_LOD_FULL);       // 0.75
    CHECK(levelAt(50, 0) == VRM_SPRING_LOD_HALF);       // 0.15
    CHECK(levelAt(150, 0) == VRM_SPRING_LOD_QUARTER);   // 0.05
    CHECK(levelAt(1000, 0) == VRM_SPRING_LOD_FROZEN);   // 0.0075
    CHECK(levelAt(10, 20) == VRM_SPRING_LOD_QUARTER);   // close but behind the camera
    lod.offscreen = 0;
    CHECK(rig.world.setSpringLod(lod));
    CHECK(levelAt(10, 20) == VRM_SPRING_LOD_FULL);
    // A pinned level wins; disabling LOD simulates every frame.
    rig.world.setAvatarSpringLod(rig.avatar, VRM_SPRING_LOD_HALF);
    CHECK(levelAt(1000, 0) == VRM_SPRING_LOD_HALF);
    rig.world.setAvatarSpringLod(rig.avatar, VRM_SPRING_LOD_AUTO);
    lod.enabled = 0;
    CHECK(rig.world.setSpringLod(lod));
    CHECK(levelAt(1000, 0) == VRM_SPRING_LOD_FULL);

    vrm_spring_lod_desc bad{1, {0.1f, 0.2f, 0.03f}, 1};  // not decreasing
    CHECK(!rig.world.setSpringLod(bad));
    bad = {1, {0.25f, 0.1f, NAN}, 1};
    CHECK(!rig.world.setSpringLod(bad));
  }
}

void testSprings() {
  const float joint[3] = {0, 1, 0};
  float t[3];

  // Validation.
  {
    SpringRig rig(1, 0, 0.4f);
    CHECK(rig.spring == 1);
    const uint32_t nodes[2] = {1, 9};
    float params[16] = {};
    vrm_spring_desc bad{};
    bad.jointCount = 2;
    bad.jointNodes = nodes;
    bad.jointParams = params;
    CHECK(rig.world.addSpring(rig.avatar, bad) == 0);  // node out of range
    bad.jointCount = 1;
    CHECK(rig.world.addSpring(rig.avatar, bad) == 0);  // too short
    vrm_spring_collider_desc c{};
    c.node = 7;
    CHECK(rig.world.addSpringCollider(rig.avatar, c) == 0);
    c.node = 0;
    c.shape = 9;
    CHECK(rig.world.addSpringCollider(rig.avatar, c) == 0);
  }

  // VRM 0.x leaves: a single joint with a virtual tail along its own bone
  // direction. Node 1 sits one unit along +X from the root, so its tail is
  // 0.07 further along +X; gravity with full drag hangs it straight down.
  {
    vrmjs::World world;
    const int32_t parents[2] = {-1, 0};
    const float trs[20] = {
        0, 0, 0, 0, 0, 0, 1, 1, 1, 1,  //
        1, 0, 0, 0, 0, 0, 1, 1, 1, 1,  //
    };
    const uint32_t avatar = world.createAvatar(2, parents, trs);
    const uint32_t nodes[1] = {1};
    float params[16] = {};
    params[1] = 0, params[2] = 2, params[3] = 1;  // stiffness, gravity, drag
    params[5] = -1;
    vrm_spring_desc desc{};
    desc.jointCount = 1;
    desc.jointNodes = nodes;
    desc.jointParams = params;
    desc.center = -1;
    CHECK(world.addSpring(avatar, desc) == 0);  // one joint needs a virtual tail
    desc.tailLength = 0.07f;
    CHECK(world.addSpring(avatar, desc) == 1);
    world.frame(0, 64, 64);
    const float* tail = world.springTail(avatar, 0);
    CHECK(near(tail[0], 1.07f) && near(tail[1], 0) && near(tail[2], 0));
    for (int i = 0; i < 600; ++i) world.frame(1.0f / 60.0f, 64, 64);
    tail = world.springTail(avatar, 0);
    CHECK(near(tail[0], 1, 2e-3f) && near(tail[1], -0.07f, 2e-3f) && near(tail[2], 0, 1e-4f));
    // The joint itself turned: its local +X now points down.
    const vrmjs::math::Mat4& m = world.nodeWorld(avatar, 1);
    CHECK(near(m.m[0], 0, 0.03f) && near(m.m[1], -1, 0.03f));
  }

  // The first frame settles the joint at rest, even with dt = 0.
  {
    SpringRig rig(1, 0, 0.4f);
    rig.world.frame(0, 64, 64);
    rig.tail(t);
    CHECK(near(t[0], 1) && near(t[1], 1) && near(t[2], 0));
  }

  // Gravity with full drag: the bone swings down and hangs, keeping its length.
  {
    SpringRig rig(2, 0, 1.0f);
    rig.run(600);
    rig.tail(t);
    CHECK(near(distance3(t, joint), 1, 1e-3f));
    CHECK(near(t[0], 0, 0.02f) && near(t[1], 0, 0.02f));
    // The simulated tail and the posed child agree.
    const float* sim = rig.world.springTail(rig.avatar, 0);
    CHECK(near(sim[0], t[0], 1e-3f) && near(sim[1], t[1], 1e-3f));
  }

  // Stiffness alone holds the rest direction.
  {
    SpringRig rig(0, 1, 0.4f);
    rig.run(120);
    rig.tail(t);
    CHECK(near(t[0], 1, 1e-3f) && near(t[1], 1, 1e-3f));
  }

  // A sphere collider under the swing path keeps the tail outside it.
  {
    vrm_spring_collider_desc sphere{};
    sphere.node = 0;
    sphere.shape = VRM_COLLIDER_SPHERE;
    sphere.offset[0] = 0.8f, sphere.offset[1] = 0.2f;
    sphere.radius = 0.3f;
    SpringRig rig(2, 0, 1.0f, -1, &sphere, 0.05f);
    rig.run(600);
    rig.tail(t);
    const float c[3] = {0.8f, 0.2f, 0};
    // One push-and-renormalize pass per collider (as three-vrm) leaves a
    // few millimetres of penetration at equilibrium.
    CHECK(distance3(t, c) >= 0.34f);
    CHECK(near(distance3(t, joint), 1, 1e-3f));
    CHECK(t[1] > 0.3f);  // held up by the sphere, not hanging at y = 0
  }

  // A capsule lying across the path does the same.
  {
    vrm_spring_collider_desc capsule{};
    capsule.node = 0;
    capsule.shape = VRM_COLLIDER_CAPSULE;
    capsule.offset[0] = 0.8f, capsule.offset[1] = 0.2f, capsule.offset[2] = -1;
    capsule.tail[0] = 0.8f, capsule.tail[1] = 0.2f, capsule.tail[2] = 1;
    capsule.radius = 0.3f;
    SpringRig rig(2, 0, 1.0f, -1, &capsule, 0.05f);
    rig.run(600);
    rig.tail(t);
    CHECK(std::sqrt((t[0] - 0.8f) * (t[0] - 0.8f) + (t[1] - 0.2f) * (t[1] - 0.2f)) >= 0.34f);
    CHECK(t[1] > 0.3f);
  }

  // A plane (extended collider) at y = 0.5 facing up: the tail stays above it.
  {
    vrm_spring_collider_desc plane{};
    plane.node = 0;
    plane.shape = VRM_COLLIDER_PLANE;
    plane.offset[1] = 0.5f;
    plane.tail[1] = 1;  // normal
    SpringRig rig(2, 0, 1.0f, -1, &plane, 0.0f);
    rig.run(600);
    rig.tail(t);
    CHECK(t[1] >= 0.48f);
  }

  // Moving the avatar: in world space the tail lags behind; with the root as
  // center it moves rigidly with the avatar.
  for (int32_t center : {-1, 0}) {
    SpringRig rig(0, 0.5f, 0.4f, center);
    rig.run(1);
    float moved[16] = {1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0.5f, 1};
    rig.world.setAvatarTransform(rig.avatar, moved);
    rig.run(1);
    rig.tail(t);
    if (center < 0) CHECK(t[2] < 0.45f);  // lags behind the move along +Z
    // Rigid move (three-vrm's previous-frame bone length stretches it a little).
    else CHECK(near(t[2], 0.5f, 1e-4f) && near(t[1], 1, 1e-4f) && t[0] > 0.99f);
  }

  // Reset after a teleport settles at rest instead of whipping.
  {
    SpringRig rig(0, 0.5f, 0.4f);
    rig.run(1);
    float moved[16] = {1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 50, 0, 0, 1};
    rig.world.setAvatarTransform(rig.avatar, moved);
    rig.world.resetSprings(rig.avatar);
    rig.run(1);
    rig.tail(t);
    CHECK(near(t[0], 51, 1e-3f) && near(t[1], 1, 1e-3f));
  }

  // Sub-stepping: one 0.1 s frame with a 0.025 s max step equals four frames.
  {
    SpringRig a(3, 0.2f, 0.3f), b(3, 0.2f, 0.3f);
    a.run(1, 0), b.run(1, 0);
    a.world.setSpringMaxStep(0.025f);
    a.run(1, 0.1f);
    b.run(4, 0.025f);
    float ta[3], tb[3];
    a.tail(ta), b.tail(tb);
    CHECK(near(ta[0], tb[0], 1e-5f) && near(ta[1], tb[1], 1e-5f));
  }

  // Live parameters and wind.
  {
    SpringRig rig(0, 0, 1.0f);
    float* params = rig.world.springParams(rig.avatar);
    CHECK(params != nullptr);
    rig.world.setSpringForce(0, 0, 3);
    rig.run(600);
    rig.tail(t);
    CHECK(t[2] > 0.95f);  // blown along +Z
    rig.world.setSpringForce(0, 0, 0);
    params[2] = 3;  // gravityPower
    rig.run(600);
    rig.tail(t);
    CHECK(t[1] < 0.05f);  // now hangs

    // Disabled springs leave the joint as it is.
    rig.world.setSpringsEnabled(rig.avatar, false);
    params[2] = 0;
    rig.world.setSpringForce(5, 0, 0);
    rig.run(10);
    float still[3];
    rig.tail(still);
    CHECK(near(still[1], t[1], 1e-5f));
    rig.world.setSpringForce(0, 0, 0);
  }
}

// Indexed draw counts of the last frame, in draw order.
std::vector<uint32_t> drawCounts(const vrmjs::World& world) {
  std::vector<uint32_t> counts;
  const auto& cmds = world.commands();
  const uint32_t* words = cmds.data();
  for (uint32_t i = 0; i < cmds.size(); i += words[i] >> 16) {
    if ((words[i] & 0xffffu) == Op::DrawIndexed) counts.push_back(words[i + 1]);
  }
  return counts;
}

vrmjs::math::Quat quatAt(const float* trs, uint32_t node) {
  const float* q = trs + node * 10 + 3;
  return {q[0], q[1], q[2], q[3]};
}

bool sameRotation(const vrmjs::math::Quat& a, const vrmjs::math::Quat& b, float eps = 1e-4f) {
  return std::fabs(std::fabs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w) - 1) < eps;
}

void testRigMath() {
  using namespace vrmjs::math;
  const Quat a = axisAngle(0, 0, 1, 0), b = axisAngle(0, 0, 1, 1.0f);
  CHECK(sameRotation(slerp(a, b, 0.5f), axisAngle(0, 0, 1, 0.5f)));
  // The shortest path is taken even when the quaternions are on opposite hemispheres.
  const Quat negB = {-b.x, -b.y, -b.z, -b.w};
  CHECK(sameRotation(slerp(a, negB, 0.5f), axisAngle(0, 0, 1, 0.5f)));
  const Quat q = fromEulerYXZ(0.3f, -0.7f, 0.2f);
  const Vec3 e = eulerYXZ(q);
  CHECK(near(e.x, 0.3f) && near(e.y, -0.7f) && near(e.z, 0.2f));
  const Vec3 r = rotate(axisAngle(0, 1, 0, 1.5707963f), {1, 0, 0});
  CHECK(near(r.x, 0) && near(r.z, -1));
}

void testConstraints() {
  using namespace vrmjs::math;
  vrmjs::World world;
  // 0 root; 1 and 2 under it; 3 at (0, 0, 0) and 4 at (0, 0, 1) under it.
  const int32_t parents[6] = {-1, 0, 0, 0, 0, 0};
  float trs[60];
  for (int n = 0; n < 6; ++n) std::memcpy(trs + n * 10, kIdentityTrs, sizeof kIdentityTrs);
  trs[4 * 10 + 2] = 1;
  const uint32_t avatar = world.createAvatar(6, parents, trs);

  // Constraint 1 depends on node 5, which constraint 2 drives: 2 runs first.
  vrm_constraint_desc follow{VRM_CONSTRAINT_ROTATION, 5, 2, 0, 1.0f};
  vrm_constraint_desc half{VRM_CONSTRAINT_ROTATION, 1, 5, 0, 0.5f};
  vrm_constraint_desc aim{VRM_CONSTRAINT_AIM, 4, 3, 0, 1.0f};  // +X towards node 4
  vrm_constraint_desc roll{VRM_CONSTRAINT_ROLL, 1, 4, 1, 1.0f};
  CHECK(world.addConstraint(avatar, follow) == 1);
  CHECK(world.addConstraint(avatar, half) == 2);
  CHECK(world.addConstraint(avatar, aim) == 3);
  CHECK(world.addConstraint(avatar, roll) == 4);
  vrm_constraint_desc bad{VRM_CONSTRAINT_AIM, 4, 3, 6, 1.0f};
  CHECK(world.addConstraint(avatar, bad) == 0);
  bad = {VRM_CONSTRAINT_ROTATION, 2, 2, 0, 1.0f};
  CHECK(world.addConstraint(avatar, bad) == 0);

  // Source: 90 degrees about Y, then 90 about X.
  float* t = world.nodeTrs(avatar);
  const Quat source = mul(axisAngle(0, 1, 0, 1.5707963f), axisAngle(1, 0, 0, 1.5707963f));
  t[13] = source.x, t[14] = source.y, t[15] = source.z, t[16] = source.w;
  world.frame(0, 10, 10);
  const Quat halfway = slerp(Quat::identity(), source, 0.5f);
  CHECK(sameRotation(quatAt(t, 5), halfway));
  CHECK(sameRotation(quatAt(t, 2), halfway));  // in the same frame
  // Roll about Y keeps only the twist: 90 degrees about Y.
  CHECK(sameRotation(quatAt(t, 4), axisAngle(0, 1, 0, 1.5707963f)));
  // Aim: node 3's +X points at node 4 (straight ahead, +Z).
  const Vec3 x = rotate(quatAt(t, 3), {1, 0, 0});
  CHECK(near(x.x, 0) && near(x.z, 1));

  // Weights are live; disabled constraints leave the nodes alone.
  world.constraintWeights(avatar)[1] = 0;
  world.frame(0, 10, 10);
  CHECK(sameRotation(quatAt(t, 2), Quat::identity()));
  world.setConstraintsEnabled(avatar, false);
  t[23] = 0.6f, t[26] = 0.8f;  // node 2 rotation
  world.frame(0, 10, 10);
  CHECK(near(t[23], 0.6f));
}

// hips at y = 1, head 0.5 above, eyes under the head.
uint32_t makeHead(vrmjs::World& world) {
  const int32_t parents[4] = {-1, 0, 1, 1};
  float trs[40];
  for (int n = 0; n < 4; ++n) std::memcpy(trs + n * 10, kIdentityTrs, sizeof kIdentityTrs);
  trs[1] = 1, trs[11] = 0.5f, trs[20] = 0.03f, trs[30] = -0.03f;
  const uint32_t avatar = world.createAvatar(4, parents, trs);
  int32_t bones[VRM_HUMAN_BONE_COUNT];
  for (int32_t& b : bones) b = -1;
  bones[0] = 0, bones[5] = 1, bones[6] = 2, bones[7] = 3;
  CHECK(world.setHumanoid(avatar, bones));
  return avatar;
}

void testLookAt() {
  using namespace vrmjs::math;
  constexpr float kRad = 3.14159265f / 180.0f;
  vrmjs::World world;
  const uint32_t avatar = makeHead(world);
  vrm_look_at_desc desc{};
  desc.type = VRM_LOOK_AT_BONE;
  desc.faceFront[2] = 1;
  for (int i = 0; i < 8; i += 2) desc.rangeMaps[i] = 90, desc.rangeMaps[i + 1] = 10;
  desc.rangeMaps[1] = 4;  // inner
  CHECK(world.setLookAt(avatar, desc));
  float* look = world.lookAtState(avatar);
  look[0] = 45, look[1] = -45;  // left, and up
  world.frame(0, 10, 10);
  const float* t = world.nodeTrs(avatar);
  // Left eye: outward (outer map, 5 degrees); right eye: inward (inner, 2).
  CHECK(sameRotation(quatAt(t, 2), fromEulerYXZ(-5 * kRad, 5 * kRad, 0)));
  CHECK(sameRotation(quatAt(t, 3), fromEulerYXZ(-5 * kRad, 2 * kRad, 0)));
  CHECK(near(look[6], 45) && near(look[7], -45));

  // A target ahead and to the avatar's left (+X), level with the head.
  look[2] = 1, look[3] = 1.5f, look[4] = 1, look[5] = 1;
  world.frame(0, 10, 10);
  CHECK(near(look[6], 45, 1e-3f) && near(look[7], 0, 1e-3f));
  // Disabled: the eyes follow the humanoid pose again.
  world.setLookAtEnabled(avatar, false);
  world.frame(0, 10, 10);
  CHECK(sameRotation(quatAt(world.nodeTrs(avatar), 2), Quat::identity()));

  // Expression type: drives the look expressions instead.
  vrmjs::World world2;
  const uint32_t avatar2 = makeHead(world2);
  vrm_expression_desc e{};
  e.group = VRM_EXPRESSION_GROUP_LOOKAT;
  for (int i = 0; i < 4; ++i) CHECK(world2.addExpression(avatar2, e) == uint32_t(i + 1));
  desc.type = VRM_LOOK_AT_EXPRESSION;
  for (int i = 0; i < 8; i += 2) desc.rangeMaps[i] = 90, desc.rangeMaps[i + 1] = 1;
  for (uint32_t i = 0; i < 4; ++i) desc.expressions[i] = i + 1;
  CHECK(world2.setLookAt(avatar2, desc));
  float* look2 = world2.lookAtState(avatar2);
  look2[0] = -30, look2[1] = 45;  // right, down
  world2.frame(0, 10, 10);
  CHECK(near(world2.expressionInput(avatar2, 0), 0) && near(world2.expressionInput(avatar2, 1), 0.5f));
  CHECK(near(world2.expressionInput(avatar2, 2), 0) && near(world2.expressionInput(avatar2, 3), 1.0f / 3));
  CHECK(world2.expressionWeights(avatar2)[1] == 0);  // the host's weights are untouched
  desc.rangeMaps[0] = 0;
  CHECK(!world2.setLookAt(avatar2, desc));
}

void testMotionOverlay() {
  vrmjs::World world;
  const uint32_t avatar = makeHumanoid(world);
  vrm_expression_desc e{};
  CHECK(world.addExpression(avatar, e) == 1);
  CHECK(world.motionOverlay(999) == nullptr);
  float* motion = world.motionOverlay(avatar);
  CHECK(motion != nullptr && motion == world.motionOverlay(avatar));
  // A fresh overlay changes nothing.
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 2).m[5], 1));

  // The spine turned 90 degrees about Z, at full weight: as if it had been posed so.
  const float h = std::sqrt(0.5f);
  float* spine = motion + 1 * VRM_MOTION_BONE_FLOATS;
  spine[0] = 0, spine[1] = 0, spine[2] = h, spine[3] = h, spine[4] = 1;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 2).m[4], -1) && near(world.nodeWorld(avatar, 2).m[5], 0));
  // The host's own pose is untouched.
  CHECK(near(world.pose(avatar)[4 + 3], 1));
  // At half weight: half way (45 degrees).
  spine[4] = 0.5f;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 2).m[4], -h) && near(world.nodeWorld(avatar, 2).m[5], h));
  // An added rotation turns what is there further: 45 + 45 degrees.
  const float s = std::sin(3.14159265f / 8), c = std::cos(3.14159265f / 8);
  spine[5] = 0, spine[6] = 0, spine[7] = s, spine[8] = c;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 2).m[4], -1) && near(world.nodeWorld(avatar, 2).m[5], 0));
  // Weight 0 with only the added rotation: 45 degrees over the posed bone.
  spine[4] = 0;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 2).m[4], -h));

  // Hips: moved towards a position by weight, plus an offset.
  float* hips = motion + VRM_MOTION_HIPS;
  hips[0] = 2, hips[1] = 1, hips[2] = 0, hips[3] = 0.5f;
  hips[4] = 0, hips[5] = 0.25f, hips[6] = 0;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 1).m[12], 1) && near(world.nodeWorld(avatar, 1).m[13], 1.25f));

  // Bad numbers are ignored rather than spread.
  spine[4] = 1, spine[0] = NAN;
  hips[0] = INFINITY;
  world.frame(0, 100, 100);
  CHECK(std::isfinite(world.nodeWorld(avatar, 2).m[4]) && std::isfinite(world.nodeWorld(avatar, 1).m[12]));

  // A new expression makes room for itself; the overlay starts afresh.
  CHECK(world.addExpression(avatar, e) == 2);
  motion = world.motionOverlay(avatar);
  CHECK(motion[VRM_MOTION_BONE_FLOATS + 4] == 0 && motion[VRM_MOTION_BONE_FLOATS + 3] == 1);
  motion[VRM_MOTION_EXPRESSIONS + VRM_MOTION_EXPRESSION_FLOATS + 0] = 1;
  motion[VRM_MOTION_EXPRESSIONS + VRM_MOTION_EXPRESSION_FLOATS + 1] = 1;
  world.frame(0, 100, 100);

  // What the frame applied can be read back; the host's pose stays its own.
  spine = motion + 1 * VRM_MOTION_BONE_FLOATS;  // the overlay was made anew for the second expression
  spine[0] = 0, spine[1] = 0, spine[2] = h, spine[3] = h, spine[4] = 1;
  spine[5] = spine[6] = spine[7] = 0, spine[8] = 1;
  world.frame(0, 100, 100);
  CHECK(world.finalPose(999) == nullptr);
  CHECK(near(world.finalPose(avatar)[4 + 2], h) && near(world.pose(avatar)[4 + 2], 0));
  // A rotation laid over a node by its index: applied for the frame, and the node's own transform kept.
  spine[4] = 0;
  CHECK(world.nodeMotion(999, 1) == nullptr);
  float* node = world.nodeMotion(avatar, 2);
  CHECK(node != nullptr && node[0] == -1 && node[VRM_NODE_MOTION_FLOATS] == -1);
  node[0] = 2, node[1] = 0, node[2] = 0, node[3] = h, node[4] = h, node[5] = 1;  // the spine's node
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 2).m[4], -1) && near(world.nodeWorld(avatar, 2).m[5], 0));
  CHECK(near(world.nodeTrs(avatar)[20 + 5], 0) && near(world.nodeTrs(avatar)[20 + 6], 1));
  CHECK(world.nodeMotion(avatar, 0) == nullptr);
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 2).m[5], 1));
}

void testIk() {
  // A left arm held straight out along +X from a shoulder at (0, 1, 0), and a left leg straight down.
  vrmjs::World world;
  const int32_t parents[7] = {-1, 0, 1, 2, 0, 4, 5};
  const float trs[70] = {
      0, 1, 0, 0, 0, 0, 1, 1, 1, 1,       // hips
      0, 0, 0, 0, 0, 0, 1, 1, 1, 1,       // upper arm
      0.3f, 0, 0, 0, 0, 0, 1, 1, 1, 1,    // lower arm
      0.3f, 0, 0, 0, 0, 0, 1, 1, 1, 1,    // hand
      0.1f, 0, 0, 0, 0, 0, 1, 1, 1, 1,    // upper leg
      0, -0.45f, 0, 0, 0, 0, 1, 1, 1, 1,  // lower leg
      0, -0.45f, 0, 0, 0, 0, 1, 1, 1, 1,  // foot, 0.1 above the floor
  };
  const uint32_t avatar = world.createAvatar(7, parents, trs);
  int32_t bones[VRM_HUMAN_BONE_COUNT];
  for (int32_t& b : bones) b = -1;
  bones[0] = 0, bones[18] = 1, bones[19] = 2, bones[20] = 3, bones[9] = 4, bones[10] = 5, bones[11] = 6;
  CHECK(world.ik(avatar) == nullptr);  // no humanoid yet
  CHECK(world.setHumanoid(avatar, bones));
  float* ik = world.ik(avatar);
  CHECK(ik != nullptr && ik[3] == 0 && ik[11] == 1);
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 3).m[12], 0.6f) && near(world.nodeWorld(avatar, 3).m[13], 1));
  CHECK(near(world.nodeWorlds(avatar)[3 * 16 + 12], 0.6f) && world.nodeWorlds(999) == nullptr);

  // The hand to a point within reach: it gets there, the elbow bends, the bone lengths hold.
  float* hand = ik;
  hand[0] = 0.3f, hand[1] = 1.2f, hand[2] = 0.2f, hand[3] = 1;
  world.frame(0, 100, 100);
  const float* at = world.nodeWorld(avatar, 3).m + 12;
  CHECK(near(at[0], 0.3f, 1e-3f) && near(at[1], 1.2f, 1e-3f) && near(at[2], 0.2f, 1e-3f));
  const float* elbow = world.nodeWorld(avatar, 2).m + 12;
  CHECK(near(std::hypot(elbow[0], elbow[1] - 1, elbow[2]), 0.3f, 1e-3f));
  CHECK(near(std::hypot(at[0] - elbow[0], at[1] - elbow[1], at[2] - elbow[2]), 0.3f, 1e-3f));
  // The hand faces as it did (it had no rotation), and the pose itself is untouched.
  CHECK(near(world.nodeWorld(avatar, 3).m[0], 1, 1e-3f) && near(world.nodeWorld(avatar, 3).m[5], 1, 1e-3f));
  CHECK(near(world.nodeTrs(avatar)[10 + 6], 1) && near(world.nodeTrs(avatar)[20 + 6], 1));
  // A pole below: the elbow drops under the line from the shoulder to the hand; above: it rises over it.
  hand[0] = 0.4f, hand[1] = 1, hand[2] = 0;
  hand[4] = 0.2f, hand[5] = -5, hand[6] = 0, hand[7] = 1;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 3).m[12], 0.4f, 1e-3f) && world.nodeWorld(avatar, 2).m[13] < 0.9f);
  CHECK(near(world.nodeWorld(avatar, 2).m[14], 0, 1e-3f));
  hand[5] = 5;
  world.frame(0, 100, 100);
  CHECK(world.nodeWorld(avatar, 2).m[13] > 1.1f && near(world.nodeWorld(avatar, 3).m[13], 1, 1e-3f));
  // Half weight: half way there. Out of reach: the arm points at it, all but straight.
  hand[7] = 0, hand[0] = 0.4f, hand[1] = 1.4f, hand[2] = 0, hand[3] = 0.5f;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 3).m[13], 1.2f, 2e-3f) && near(world.nodeWorld(avatar, 3).m[12], 0.5f, 2e-3f));
  hand[0] = 0, hand[1] = 9, hand[3] = 1;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 3).m[12], 0, 1e-2f) && near(world.nodeWorld(avatar, 3).m[13], 1.6f, 1e-3f));
  // A rotation for the hand alone.
  const float h = std::sqrt(0.5f);
  hand[3] = 0, hand[8] = 0, hand[9] = 0, hand[10] = h, hand[11] = h, hand[12] = 1;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 3).m[12], 0.6f) && near(world.nodeWorld(avatar, 3).m[1], 1, 1e-3f));
  hand[12] = 0;

  // A floor above the sole: the foot is lifted onto it and the knee comes forward.
  float* foot = ik + 2 * VRM_IK_FLOATS;
  foot[13] = 0.2f, foot[14] = 1;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 6).m[13], 0.3f, 1e-3f) && near(world.nodeWorld(avatar, 6).m[12], 0.1f, 1e-3f));
  CHECK(world.nodeWorld(avatar, 5).m[14] > 0.05f);
  // A floor under it changes nothing.
  foot[13] = -1;
  world.frame(0, 100, 100);
  CHECK(near(world.nodeWorld(avatar, 6).m[13], 0.1f) && near(world.nodeWorld(avatar, 5).m[14], 0));
  // Bad numbers are ignored.
  hand[0] = NAN, hand[3] = 1;
  world.frame(0, 100, 100);
  CHECK(std::isfinite(world.nodeWorld(avatar, 3).m[12]));

  // Bounds: nothing is drawn, so there are none.
  float box[6];
  CHECK(!world.bounds(avatar, box) && !world.bounds(999, box));
}

void testAnimation() {
  using namespace vrmjs::math;
  vrmjs::World world;
  const uint32_t avatar = makeHumanoid(world);
  vrm_expression_desc e{};
  CHECK(world.addExpression(avatar, e) == 1);

  // Spine: identity to 90 degrees about Z over one second. Hips: a constant
  // position from a rig twice as tall. Expression: a step from 0 to 1 at 0.5.
  const float h = std::sqrt(0.5f);
  const float spineTimes[2] = {0, 1};
  const float spineValues[8] = {0, 0, 0, 1, 0, 0, h, h};
  const float hipsTimes[1] = {0};
  const float hipsValues[3] = {0.2f, 2, 0};
  const float exprTimes[2] = {0, 0.5f};
  const float exprValues[2] = {0, 1};
  vrm_track_desc tracks[3] = {
      {VRM_CHANNEL_BONE + 1, VRM_INTERPOLATION_LINEAR, 2, spineTimes, spineValues},
      {VRM_CHANNEL_HIPS_POSITION, VRM_INTERPOLATION_LINEAR, 1, hipsTimes, hipsValues},
      {VRM_CHANNEL_EXPRESSION + 0, VRM_INTERPOLATION_STEP, 2, exprTimes, exprValues},
  };
  vrm_clip_desc clip{3, tracks, 2.0f, 1, 0};
  const uint32_t handle = world.addClip(clip);
  CHECK(handle == 1 && near(world.clipDuration(handle), 1));
  const uint32_t map[1] = {1};
  const uint32_t action = world.addAction(avatar, handle, map, 1);
  CHECK(action == 1);
  float* state = world.actions(avatar);
  CHECK(state[0] == 0 && state[1] == 1 && state[2] == 1 && state[3] == 1 && state[5] == 0);

  world.frame(0.5f, 10, 10);
  CHECK(near(state[0], 0.5f));
  CHECK(sameRotation(quatAt(world.nodeTrs(avatar), 2), axisAngle(0, 0, 1, 0.7853982f)));
  CHECK(near(world.nodeWorld(avatar, 1).m[12], 0.1f) && near(world.nodeWorld(avatar, 1).m[13], 1));
  CHECK(near(world.expressionInput(avatar, 0), 1));
  CHECK(world.pose(avatar)[4 + 3] == 1);  // the host's pose is untouched

  // Half weight blends halfway back to the host's pose.
  state[2] = 0.5f;
  world.frame(0, 10, 10);
  CHECK(sameRotation(quatAt(world.nodeTrs(avatar), 2), axisAngle(0, 0, 1, 0.3926991f)));

  // Fades move the weight at a fixed rate, then stop.
  state[4] = 1, state[5] = 2;
  world.frame(0.125f, 10, 10);
  CHECK(near(state[2], 0.75f) && state[5] == 2);
  world.frame(0.25f, 10, 10);
  CHECK(state[2] == 1 && state[5] == 0);
  state[0] = 0.5f;

  // Looping wraps; holding clamps at the end.
  state[2] = 1;
  world.frame(0.75f, 10, 10);
  CHECK(near(state[0], 0.25f));
  state[3] = 0;
  world.frame(5, 10, 10);
  CHECK(near(state[0], 1));
  CHECK(sameRotation(quatAt(world.nodeTrs(avatar), 2), axisAngle(0, 0, 1, 1.5707963f)));

  // Cubic spline with zero tangents: halfway is the average.
  const float cubic[24] = {0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0,  //
                           0, 0, 0, 0, 0, 0, h, h, 0, 0, 0, 0};
  vrm_track_desc cubicTrack{VRM_CHANNEL_BONE + 1, VRM_INTERPOLATION_CUBICSPLINE, 2, spineTimes, cubic};
  vrm_clip_desc cubicClip{1, &cubicTrack, 0, 0, 0};
  const uint32_t cubicHandle = world.addClip(cubicClip);
  world.removeAction(avatar, action);
  CHECK(world.addAction(avatar, cubicHandle, nullptr, 0) == 1);
  state = world.actions(avatar);
  state[0] = 0.5f, state[1] = 0;
  world.frame(0.1f, 10, 10);
  CHECK(near(state[0], 0.5f));
  CHECK(sameRotation(quatAt(world.nodeTrs(avatar), 2), axisAngle(0, 0, 1, 0.7853982f), 1e-3f));

  // Removing the clip stops the action: back to the host's pose.
  world.removeClip(cubicHandle);
  world.frame(0, 10, 10);
  CHECK(sameRotation(quatAt(world.nodeTrs(avatar), 2), Quat::identity()));

  // Invalid clips are rejected.
  const float backwards[2] = {1, 0};
  vrm_track_desc badTrack{VRM_CHANNEL_BONE, VRM_INTERPOLATION_LINEAR, 2, backwards, spineValues};
  vrm_clip_desc bad{1, &badTrack, 0, 0, 0};
  CHECK(world.addClip(bad) == 0);
  badTrack = {VRM_CHANNEL_EXPRESSION + 1, VRM_INTERPOLATION_LINEAR, 2, spineTimes, spineValues};
  bad = {1, &badTrack, 0, 1, 0};
  CHECK(world.addClip(bad) == 0);
}

void testFirstPerson() {
  vrmjs::World world;
  const uint32_t avatar = makeHead(world);
  const uint32_t joints[2] = {0, 1};  // hips, head
  const uint32_t skin = world.addSkin(avatar, 2, joints, nullptr);
  const float positions[12] = {0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0};
  const uint16_t jointIdx[16] = {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0};
  const float weights[16] = {1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0.5f, 0.5f, 0, 0};  // vertex 3 uses the head
  const uint16_t indices[6] = {0, 1, 2, 1, 3, 2};
  vrm_primitive_desc desc{};
  desc.skin = skin;
  desc.vertexCount = 4;
  desc.positions = positions;
  desc.joints = jointIdx;
  desc.weights = weights;
  desc.indexCount = 6;
  desc.indices = indices;
  desc.indexSize = 2;
  desc.firstPerson = VRM_FIRST_PERSON_AUTO;
  CHECK(world.addPrimitive(avatar, desc) == 1);
  desc.firstPerson = VRM_FIRST_PERSON_FIRST_ONLY;
  CHECK(world.addPrimitive(avatar, desc) == 2);
  desc.skin = 0;
  desc.node = 2;  // an eye, under the head
  desc.firstPerson = VRM_FIRST_PERSON_AUTO;
  CHECK(world.addPrimitive(avatar, desc) == 3);
  desc.firstPerson = 9;
  CHECK(world.addPrimitive(avatar, desc) == 0);

  // One draw per primitive first, then merged (same material: one draw).
  world.setMerging(false);
  world.frame(0, 10, 10);
  CHECK((drawCounts(world) == std::vector<uint32_t>{6, 6, 6}));
  CHECK(world.setView(avatar, VRM_VIEW_FIRST_PERSON));
  world.frame(0, 10, 10);
  CHECK((drawCounts(world) == std::vector<uint32_t>{3, 6}));  // headless, first-person only
  world.setView(avatar, VRM_VIEW_THIRD_PERSON);
  world.frame(0, 10, 10);
  CHECK((drawCounts(world) == std::vector<uint32_t>{6, 6}));  // full, eye mesh
  CHECK(!world.setView(avatar, 7));
  world.setMerging(true);
  world.frame(0, 10, 10);
  CHECK((drawCounts(world) == std::vector<uint32_t>{12}));
  world.setView(avatar, VRM_VIEW_FIRST_PERSON);
  world.frame(0, 10, 10);
  CHECK((drawCounts(world) == std::vector<uint32_t>{9}));
  world.setView(avatar, VRM_VIEW_ALL);
  world.frame(0, 10, 10);
  CHECK((drawCounts(world) == std::vector<uint32_t>{18}));
  CHECK(world.mergedIndexListCount() == 1);  // lists for other views were freed
}

// Clip-space position of `p` under a column-major matrix.
void project(const float* m, const float* p, float* out) {
  float r[4];
  for (int i = 0; i < 4; ++i) r[i] = m[i] * p[0] + m[4 + i] * p[1] + m[8 + i] * p[2] + m[12 + i];
  for (int i = 0; i < 3; ++i) out[i] = r[i] / r[3];
}

void testShadows() {
  vrmjs::World world;
  uint32_t passes[2];
  auto beginPasses = [&]() {
    return walk(world.commands().data(), world.commands().size()).byOp[vrmjs::protocol::Op::BeginPass];
  };
  const uint32_t avatar = makeHead(world);
  const uint32_t joints[2] = {0, 1};  // hips, head
  const uint32_t skin = world.addSkin(avatar, 2, joints, nullptr);
  const float positions[12] = {0, 0, 0, 0.3f, 0, 0, 0, 1.6f, 0, 0.3f, 1.6f, 0.2f};
  const uint16_t jointIdx[16] = {0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0};
  const float weights[16] = {1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0.5f, 0.5f, 0, 0};
  vrm_primitive_desc desc{};
  desc.skin = skin;
  desc.vertexCount = 4;
  desc.positions = positions;
  desc.joints = jointIdx;
  desc.weights = weights;
  CHECK(world.addPrimitive(avatar, desc) == 1);

  world.frame(0, 10, 10);
  passes[0] = beginPasses();
  CHECK(passes[0] == 1);  // off by default
  CHECK(world.shadowMatrix() == nullptr);

  vrm_shadow_desc shadow{};
  shadow.enabled = 1;
  shadow.mapSize = 512;
  shadow.radius = 1;
  shadow.intensity = 1;
  shadow.fit = 1;
  CHECK(world.setShadow(shadow));
  const float dir[3] = {-0.6f, -0.5f, -0.62f}, white[3] = {1, 1, 1};
  world.setLight(dir, white);

  // The fitted light frustum holds every skinned vertex, however the joints move.
  float* trs = world.nodeTrs(avatar);
  const float turns[3][4] = {{0, 0, 0, 1}, {0, 0, 0.7071068f, 0.7071068f}, {0.7071068f, 0, 0, -0.7071068f}};
  for (const auto& q : turns) {
    std::memcpy(trs + 13, q, sizeof q);  // the head joint (node 1)
    trs[0] = q[2] * 3;                   // and move the whole avatar
    world.frame(0, 10, 10);
    CHECK(beginPasses() == 2);
    const float* m = world.shadowMatrix();
    CHECK(m != nullptr);
    if (!m) break;
    for (uint32_t v = 0; v < 4; ++v) {
      float skinned[3] = {0, 0, 0};
      for (int k = 0; k < 4; ++k) {
        const float w = weights[v * 4 + k];
        if (w == 0) continue;
        float p[3];
        vrmjs::math::transformPoint(world.nodeWorld(avatar, joints[jointIdx[v * 4 + k]]), positions + v * 3, p);
        for (int c = 0; c < 3; ++c) skinned[c] += w * p[c];
      }
      float clip[3];
      project(m, skinned, clip);
      CHECK(std::fabs(clip[0]) < 1 && std::fabs(clip[1]) < 1 && clip[2] > 0 && clip[2] < 1);
    }
  }

  // Nothing casts: no shadow pass.
  world.setAvatarShadow(avatar, false, true);
  world.frame(0, 10, 10);
  CHECK(beginPasses() == 1 && world.shadowMatrix() == nullptr);
  world.setAvatarShadow(avatar, true, true);

  // A fixed light camera, as three.js: target (0, 1, 0) seen from 2 m back.
  const float back[3] = {0, 0, -1};
  world.setLight(back, white);
  shadow.fit = 0;
  shadow.target[1] = 1;
  shadow.distance = 2;
  shadow.bounds[0] = -1, shadow.bounds[1] = 1, shadow.bounds[2] = -0.5f, shadow.bounds[3] = 0.5f;
  shadow.near = 1, shadow.far = 3;
  CHECK(world.setShadow(shadow));
  world.frame(0, 10, 10);
  const float* m = world.shadowMatrix();
  CHECK(m != nullptr);
  if (m) {
    const float a[3] = {0, 1, 0}, b[3] = {1, 1.5f, 1};
    float clip[3];
    project(m, a, clip);
    CHECK(near(clip[0], 0) && near(clip[1], 0) && near(clip[2], 0.5f));
    project(m, b, clip);
    CHECK(near(clip[0], 1) && near(clip[1], 1) && near(clip[2], 0));
  }

  // Validation.
  vrm_shadow_desc bad = shadow;
  bad.bias = NAN;
  CHECK(!world.setShadow(bad));
  bad = shadow;
  bad.bounds[1] = bad.bounds[0];
  CHECK(!world.setShadow(bad));
  shadow.enabled = 0;
  CHECK(world.setShadow(shadow));
  world.frame(0, 10, 10);
  CHECK(beginPasses() == 1);
}
}  // namespace

// Avatars loaded from the same model share their geometry; each keeps its
// own output vertices, morph accumulator and weights.
void testMeshSharing() {
  vrmjs::World world;
  const int32_t parent = -1;
  const float positions[9] = {0, 0, 0, 1, 0, 0, 0, 1, 0};
  const float other[9] = {0, 0, 0, 2, 0, 0, 0, 2, 0};
  const float deltas[9] = {0, 0, 0, 0, 0, 0, 0, 0, 1};
  vrm_primitive_desc desc{};
  desc.vertexCount = 3;
  desc.positions = positions;
  desc.morphTargetCount = 1;
  desc.morphPositions = deltas;
  const uint32_t a = world.createAvatar(1, &parent, kIdentityTrs);
  const uint32_t b = world.createAvatar(1, &parent, kIdentityTrs);
  const uint32_t c = world.createAvatar(1, &parent, kIdentityTrs);
  CHECK(world.addPrimitive(a, desc) == 1);
  CHECK(world.addPrimitive(b, desc) == 1);
  desc.positions = other;
  CHECK(world.addPrimitive(c, desc) == 1);
  CHECK(world.meshCount() == 2);
  CHECK(world.sourceVertexHighWater() == 6);

  // Weights are per avatar: only a's target is active.
  CHECK(world.setMorphWeight(a, 0, 0, 1.0f));
  world.frame(0.0f, 100, 100);
  CHECK(world.vertexHighWater() == 9);
  CHECK(world.lastActiveTargetCount() == 1);
  CHECK(countOp(world, Op::Dispatch) == 3);  // palette, morph, skin
  CHECK(world.setMorphWeight(b, 0, 0, 0.5f));
  world.frame(0.0f, 100, 100);
  CHECK(world.lastActiveTargetCount() == 2);
  CHECK(world.lastDrawCount() == 3);

  // The mesh lives while any avatar uses it; its ranges are then reused.
  world.destroyAvatar(a);
  CHECK(world.meshCount() == 2);
  world.destroyAvatar(b);
  CHECK(world.meshCount() == 1);
  world.frame(0.0f, 100, 100);
  CHECK(world.lastDrawCount() == 1);
  const uint32_t d = world.createAvatar(1, &parent, kIdentityTrs);
  desc.positions = positions;
  CHECK(world.addPrimitive(d, desc) == 1);
  CHECK(world.meshCount() == 2);
  CHECK(world.sourceVertexHighWater() == 6);
  CHECK(world.vertexHighWater() == 9);
  world.frame(0.0f, 100, 100);
  CHECK(countOp(world, Op::DrawIndexed) == 2);
}

// Textures are packed into texture arrays by size, format and mip count at
// the next frame; materials binding the same arrays share a bind group.
void testTextureArrays() {
  vrmjs::World world;
  world.frame(0, 10, 10);
  std::vector<uint32_t> pixels(16, 0xff0000ffu);
  const uint32_t a = world.addTexture(0, pixels.data(), 4, 4, TextureFormat::Rgba8UnormSrgb, TextureFlags::GenerateMips);
  const uint32_t b = world.addTexture(0, pixels.data(), 4, 4, TextureFormat::Rgba8UnormSrgb, TextureFlags::GenerateMips);
  const uint32_t c = world.addTexture(0, pixels.data(), 2, 2, TextureFormat::Rgba8UnormSrgb, TextureFlags::GenerateMips);
  const uint32_t linear = world.addTexture(0, pixels.data(), 4, 4, TextureFormat::Rgba8Unorm, TextureFlags::GenerateMips);
  vrm_material_desc desc = whiteMaterial();
  desc.baseColorTexture = a;
  desc.textures[VRM_TEXTURE_SHADE] = c;
  const uint32_t first = world.addMaterial(desc);
  desc.baseColorTexture = b;  // another layer of the same array
  const uint32_t second = world.addMaterial(desc);
  desc.textures[VRM_TEXTURE_NORMAL] = linear;
  const uint32_t third = world.addMaterial(desc);
  CHECK(first && second && third);
  world.frame(0, 10, 10);
  CHECK(countOp(world, Op::CreateTextureArray) == 3);  // 4x4 sRGB (2 layers), 2x2 sRGB, 4x4 linear
  CHECK(countOp(world, Op::CopyTextureToLayer) == 4);
  CHECK(countOp(world, Op::CreateBindGroup) == 2);     // first and second share one
  CHECK(world.textureArrayCount() == 3);
  CHECK(world.textureLayer(a) == 0 && world.textureLayer(b) == 1);
  CHECK(world.gpuMaterial(second).layers[VRM_TEXTURE_BASE] == 1);

  // A freed layer is reused by the next texture of that class; an array goes
  // when its last layer does.
  world.removeTexture(a);
  const uint32_t d = world.addTexture(0, pixels.data(), 4, 4, TextureFormat::Rgba8UnormSrgb, TextureFlags::GenerateMips);
  world.frame(0, 10, 10);
  CHECK(countOp(world, Op::CreateTextureArray) == 0);
  CHECK(world.textureLayer(d) == 0);
  world.removeTexture(c);
  world.frame(0, 10, 10);
  CHECK(world.textureArrayCount() == 2);
  // A texture removed before it was packed never reaches an array.
  const uint32_t e = world.addTexture(0, pixels.data(), 8, 8, TextureFormat::Rgba8UnormSrgb, 0);
  world.removeTexture(e);
  world.frame(0, 10, 10);
  CHECK(countOp(world, Op::CreateTextureArray) == 0);
}

// Opaque primitives with different materials but the same pipelines and
// bind group merge per avatar; so do consecutive blended ones (keeping their
// order); avatars from the same model share the merged lists and draw as
// instances.
void testPrimitiveMerging() {
  vrmjs::World world;
  vrm_material_desc red = whiteMaterial();
  red.baseColor[1] = red.baseColor[2] = 0;
  vrm_material_desc blue = whiteMaterial();
  blue.baseColor[0] = blue.baseColor[1] = 0;
  vrm_material_desc glass = whiteMaterial();
  glass.alphaMode = VRM_ALPHA_BLEND;
  vrm_material_desc tint = glass;
  tint.baseColor[3] = 0.5f;
  const uint32_t mats[4] = {world.addMaterial(red), world.addMaterial(blue), world.addMaterial(glass),
                            world.addMaterial(tint)};
  const int32_t parent = -1;
  const float positions[9] = {0, 0, 0, 1, 0, 0, 0, 1, 0};
  vrm_primitive_desc desc{};
  desc.vertexCount = 3;
  desc.positions = positions;
  uint32_t avatars[2];
  for (uint32_t& a : avatars) {
    a = world.createAvatar(1, &parent, kIdentityTrs);
    for (uint32_t m : mats) {
      desc.material = m;
      CHECK(world.addPrimitive(a, desc) != 0);
    }
  }
  world.frame(0, 10, 10);
  CHECK(world.lastDrawCount() == 4);  // per avatar: red + blue, glass + tint
  CHECK(world.mergedIndexListCount() == 1);  // both pairs have the same layout
  CHECK(world.vertexHighWater() == 24);
  // The merged pair of both avatars is one instanced draw of 6 indices.
  bool found = false;
  const uint32_t* w = world.commands().data();
  for (uint32_t i = 0; i < world.commands().size(); i += w[i] >> 16) {
    if ((w[i] & 0xffff) == Op::DrawIndexed && w[i + 1] == 6) found = w[i + 2] == 2;
  }
  CHECK(found);

  world.setMerging(false);
  world.frame(0, 10, 10);
  CHECK(world.lastDrawCount() == 8);
  CHECK(world.mergedIndexListCount() == 0);

  // A destroyed avatar's block is reused; the survivor keeps drawing merged.
  world.setMerging(true);
  world.destroyAvatar(avatars[0]);
  world.frame(0, 10, 10);
  CHECK(world.lastDrawCount() == 2);
  CHECK(world.mergedIndexListCount() == 1);
}

// Finds the nth command with the given opcode; returns its payload, or null.
const uint32_t* findCommand(const vrmjs::World& world, uint32_t op, uint32_t nth = 0) {
  const uint32_t* words = world.commands().data();
  const uint32_t count = static_cast<uint32_t>(world.commands().size());
  for (uint32_t i = 0; i < count; i += words[i] >> 16) {
    if ((words[i] & 0xffffu) == op && nth-- == 0) return words + i + 1;
  }
  return nullptr;
}

// Worlds for backends without compute shaders (WebGL2): the palette and the
// morph sums come from the CPU, and feedback passes skin the vertices.
void testNoCompute() {
  vrmjs::World world(VRM_WORLD_NO_COMPUTE);
  const int32_t parents[2] = {-1, 0};
  const float trs[20] = {
      0, 0, 0, 0, 0, 0, 1, 1, 1, 1,  //
      0, 1, 0, 0, 0, 0, 1, 1, 1, 1,  //
  };
  const uint32_t avatar = world.createAvatar(2, parents, trs);
  const uint32_t joints[1] = {1};
  float inverseBind[16] = {};
  inverseBind[0] = inverseBind[5] = inverseBind[10] = inverseBind[15] = 1;
  inverseBind[13] = -1;  // the joint sits at y = 1
  const uint32_t skin = world.addSkin(avatar, 1, joints, inverseBind);

  const float positions[9] = {0, 0, 0, 1, 0, 0, 0, 1, 0};
  const uint16_t jointIdx[12] = {};
  const float weights[12] = {1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0};
  const uint16_t indices[3] = {0, 1, 2};
  // One target: moves vertex 1 by (0, 0, 2) and vertex 2 by (4, 0, 0).
  const float morphPositions[9] = {0, 0, 0, 0, 0, 2, 4, 0, 0};
  vrm_primitive_desc desc{};
  desc.node = 1;
  desc.skin = skin;
  desc.vertexCount = 3;
  desc.positions = positions;
  desc.joints = jointIdx;
  desc.weights = weights;
  desc.indexCount = 3;
  desc.indices = indices;
  desc.indexSize = 2;
  desc.morphTargetCount = 1;
  desc.morphPositions = morphPositions;
  CHECK(world.addPrimitive(avatar, desc) == 1);
  // A second, unskinned primitive on node 0 with four vertices.
  const float quad[12] = {0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0};
  const uint16_t quadIndices[6] = {0, 1, 2, 0, 2, 3};
  vrm_primitive_desc plain{};
  plain.node = 0;
  plain.vertexCount = 4;
  plain.positions = quad;
  plain.indexCount = 6;
  plain.indices = quadIndices;
  plain.indexSize = 2;
  CHECK(world.addPrimitive(avatar, plain) == 2);

  // Move the avatar, so the palette is not the identity.
  float transform[16] = {};
  transform[0] = transform[5] = transform[10] = transform[15] = 1;
  transform[12] = 3;
  world.setAvatarTransform(avatar, transform);
  world.frame(0, 64, 64);
  Counts c = walk(world.commands().data(), static_cast<uint32_t>(world.commands().size()));
  CHECK(c.wellFormed);
  CHECK(c.byOp[Op::CreateComputePipeline] == 0);
  CHECK(c.byOp[Op::BeginComputePass] == 0 && c.byOp[Op::Dispatch] == 0);
  CHECK(c.byOp[Op::BeginFeedbackPass] == 1 && c.byOp[Op::EndFeedbackPass] == 1);
  // One feedback draw per primitive instance, covering the avatar's block.
  const uint32_t* pass = findCommand(world, Op::BeginFeedbackPass);
  CHECK(pass && pass[1] == 0 && pass[2] == 7 * 32);
  const uint32_t* draw0 = findCommand(world, Op::Draw, 0);
  const uint32_t* draw1 = findCommand(world, Op::Draw, 1);
  CHECK(draw0 && draw1 && draw0[0] + draw1[0] == 7);
  CHECK(draw0 && draw1 && draw0[1] == 1 && draw0[3] == 0 && draw1[3] == 1);  // instance index = chunk
  CHECK(draw0 && draw1 && draw0[2] + draw1[2] == std::max(draw0[0], draw1[0]));  // first vertex = first source vertex
  CHECK(world.lastDrawCount() == 1);  // the two primitives still merge into one visible draw

  // The palette upload holds finished matrices (world x inverse bind) as
  // rows: the avatar's translation, with the bind pose undone.
  CHECK(world.jointPalette()[3] == 3.0f && world.jointPalette()[7] == 0.0f);

  // Morph weights are summed on the CPU and uploaded as floats.
  CHECK(world.setMorphWeight(avatar, 1, 0, 0.5f));
  world.frame(0, 64, 64);
  c = walk(world.commands().data(), static_cast<uint32_t>(world.commands().size()));
  CHECK(c.byOp[Op::ClearBuffer] == 0);
  const float* sums = world.morphSums(avatar, 0);
  CHECK(sums && near(sums[6 + 2], 1.0f) && near(sums[12 + 0], 2.0f) && near(sums[0], 0.0f));
  // Back to zero: nothing is uploaded, the flag tells the shader to skip the sums.
  CHECK(world.setMorphWeight(avatar, 1, 0, 0.0f));
  world.frame(0, 64, 64);
  CHECK(world.morphFlag(avatar, 0) == 0);

  // Draws take the skinned vertices as attributes: a VertexInput pipeline
  // (32-byte vertices, three attributes), and each draw binds the skinned
  // buffer at its own first vertex, one instance per draw.
  {
    world.frame(0, 64, 64);  // a frame with nothing new, so every command is this frame's
    const auto& cmds = world.commands();
    const uint32_t* words = cmds.data();
    bool inPass = false, bound = false;
    uint32_t draws = 0;
    for (uint32_t i = 0; i < cmds.size(); i += words[i] >> 16) {
      const uint32_t op = words[i] & 0xffffu;
      if (op == Op::BeginPass) inPass = true, bound = false;
      if (op == Op::EndPass) inPass = false;
      if (inPass && op == Op::SetVertexBuffer) bound = words[i + 1] == 0 && words[i + 3] % 32 == 0;
      if (inPass && op == Op::DrawIndexed) {
        CHECK(bound && words[i + 2] == 1 && words[i + 4] == 0);
        ++draws, bound = false;
      }
    }
    CHECK(draws == 1);
  }
  {
    vrmjs::World fresh(VRM_WORLD_NO_COMPUTE);
    const uint32_t a = fresh.createAvatar(2, parents, trs);
    CHECK(fresh.addPrimitive(a, plain) == 1);
    fresh.frame(0, 64, 64);
    const auto& cmds = fresh.commands();
    const uint32_t* words = cmds.data();
    uint32_t inputPipelines = 0, otherRenderPipelines = 0;
    for (uint32_t i = 0; i < cmds.size(); i += words[i] >> 16) {
      if ((words[i] & 0xffffu) != Op::CreatePipeline) continue;
      const uint32_t flags = words[i + 6];
      if (flags & PipelineFlags::Feedback) continue;
      if ((flags & PipelineFlags::VertexInput) && words[i + 8] == 32 && words[i + 10] == 3) ++inputPipelines;
      else ++otherRenderPipelines;
    }
    CHECK(inputPipelines >= 1 && otherRenderPipelines == 0);
  }

  world.destroyAvatar(avatar);
  world.frame(0, 64, 64);
  c = walk(world.commands().data(), static_cast<uint32_t>(world.commands().size()));
  CHECK(c.wellFormed && c.byOp[Op::BeginFeedbackPass] == 0);
}

// Physics beyond three-vrm's: all opt-in.
void testSpringPhysics() {
  float ta[3], tb[3];
  // Time correction changes nothing at 60 Hz...
  {
    SpringRig a(1, 0.5f, 0.4f), b(1, 0.5f, 0.4f);
    b.world.setSpringFlags(b.avatar, VRM_SPRING_TIME_CORRECTED);
    a.run(40), b.run(40);
    a.tail(ta), b.tail(tb);
    CHECK(distance3(ta, tb) < 1e-4f);
  }
  // ...and gives the same swing at 30 Hz and 120 Hz, where plain springs differ.
  {
    float apart[2];
    for (int corrected = 0; corrected < 2; ++corrected) {
      SpringRig slow(1, 0, 0.1f), fast(1, 0, 0.1f);
      if (corrected) {
        slow.world.setSpringFlags(slow.avatar, VRM_SPRING_TIME_CORRECTED);
        fast.world.setSpringFlags(fast.avatar, VRM_SPRING_TIME_CORRECTED);
      }
      slow.run(1, 0), fast.run(1, 0);
      slow.run(12, 1.0f / 30.0f), fast.run(48, 1.0f / 120.0f);
      slow.tail(ta), fast.tail(tb);
      apart[corrected] = distance3(ta, tb);
    }
    std::printf("spring frame-rate dependence (30 Hz vs 120 Hz after 0.4 s): %.3f m plain, %.3f m time-corrected\n", apart[0], apart[1]);
    CHECK(apart[1] < 0.05f && apart[0] > 4 * apart[1]);
  }
  // Angle limit: under gravity the bone hangs straight down (90 degrees from
  // rest); limited to 30 degrees it stops there.
  {
    SpringRig rig(3, 0, 1.0f);
    rig.run(300);
    rig.tail(ta);
    CHECK(near(ta[0], 0, 1e-2f) && near(ta[1], 0, 1e-2f));
    SpringRig limited(3, 0, 1.0f);
    limited.world.springParams(limited.avatar)[7] = 3.14159265f / 6;
    limited.run(300);
    limited.tail(ta);
    CHECK(near(ta[0], 0.8660254f, 1e-3f) && near(ta[1], 0.5f, 1e-3f));
  }
  // Bone collision: a sphere under the middle of the bone, out of the
  // tail's reach. The tail alone swings past it; the whole bone rests on it.
  {
    vrm_spring_collider_desc sphere{};
    sphere.node = 0;
    sphere.shape = VRM_COLLIDER_SPHERE;
    sphere.offset[0] = 0.5f, sphere.offset[1] = 0.6f;
    sphere.radius = 0.3f;
    SpringRig plain(3, 0, 1.0f, -1, &sphere), whole(3, 0, 1.0f, -1, &sphere);
    whole.world.setSpringFlags(whole.avatar, VRM_SPRING_BONE_COLLISION);
    plain.run(300), whole.run(300);
    plain.tail(ta), whole.tail(tb);
    CHECK(near(ta[0], 0, 1e-2f));
    // Distance from the sphere's centre to the bone (joint at (0, 1, 0)).
    const float d[2] = {tb[0], tb[1] - 1};
    const float along = std::clamp(0.5f * d[0] - 0.4f * d[1], 0.0f, 1.0f);
    const float gap = std::hypot(along * d[0] - 0.5f, along * d[1] + 0.4f);
    CHECK(tb[0] > 0.5f && gap > 0.29f && gap < 0.35f);
  }
  // A joint inside a collider (a skirt hanging from inside the leg
  // capsules): the bone starts inside it, so only its tail collides and
  // whole-bone collision leaves it where plain VRM collision does.
  {
    vrm_spring_collider_desc sphere{};
    sphere.node = 0;
    sphere.shape = VRM_COLLIDER_SPHERE;
    sphere.offset[0] = 0.1f, sphere.offset[1] = 0.9f;  // the joint is at (0, 1, 0)
    sphere.radius = 0.3f;
    SpringRig plain(0, 2, 0.6f, -1, &sphere), whole(0, 2, 0.6f, -1, &sphere);
    whole.world.setSpringFlags(whole.avatar, VRM_SPRING_BONE_COLLISION);
    plain.run(300), whole.run(300);
    plain.tail(ta), whole.tail(tb);
    CHECK(near(ta[0], tb[0], 1e-4f) && near(ta[1], tb[1], 1e-4f) && near(ta[2], tb[2], 1e-4f));
    CHECK(near(tb[0], 1, 1e-2f) && near(tb[1], 1, 1e-2f));  // still at rest
  }
  // Relative wind: soft and stiff springs lean alike, about atan(strength).
  {
    SpringRig soft(0, 0.2f, 0.6f), stiff(0, 3.0f, 0.6f);
    soft.world.setSpringWind(0, 0, 1), stiff.world.setSpringWind(0, 0, 1);
    soft.run(900), stiff.run(900);
    float sa[3], sb[3];
    soft.tail(sa), stiff.tail(sb);
    CHECK(sa[2] > 0.1f && near(sa[2], sb[2], 0.02f) && near(sa[0], sb[0], 0.02f) && near(sa[1], sb[1], 0.02f));
  }
  // Gusts: a steady wind settles, a turbulent one keeps moving.
  {
    SpringRig steady(0, 0, 0.6f), gusty(0, 0, 0.6f);
    steady.world.setSpringForce(0, 0, 3), gusty.world.setSpringForce(0, 0, 3);
    gusty.world.setSpringTurbulence(1, 1, 1);
    steady.run(600), gusty.run(600);
    float sa[3], sb[3];
    steady.tail(sa), gusty.tail(sb);
    float steadyMoved = 0, gustyMoved = 0;
    for (int i = 0; i < 60; ++i) {
      steady.run(1), gusty.run(1);
      steady.tail(ta), gusty.tail(tb);
      steadyMoved = std::max(steadyMoved, distance3(ta, sa));
      gustyMoved = std::max(gustyMoved, distance3(tb, sb));
    }
    CHECK(steadyMoved < 1e-3f && gustyMoved > 0.05f);
  }
}

// Accessories: an avatar attached to a node of another follows it.
void testAttachment() {
  vrmjs::World world;
  const int32_t one[1] = {-1};
  const float rest1[10] = {0, 0, 0, 0, 0, 0, 1, 1, 1, 1};
  // The accessory is created first, so it has to be updated out of handle order.
  const uint32_t hat = world.createAvatar(1, one, rest1);
  const int32_t parents[2] = {-1, 0};
  const float trs[20] = {
      0, 0, 0, 0, 0, 0, 1, 1, 1, 1,  //
      0, 1, 0, 0, 0, 0, 1, 1, 1, 1,  //
  };
  const uint32_t body = world.createAvatar(2, parents, trs);
  float offset[16] = {};
  offset[0] = offset[5] = offset[10] = offset[15] = 1;
  offset[13] = 0.5f;
  CHECK(!world.attachAvatar(hat, body, 2, offset));   // no such node
  CHECK(!world.attachAvatar(hat, hat, 0, offset));    // itself
  CHECK(!world.attachAvatar(hat, 99, 0, offset));
  CHECK(world.attachAvatar(hat, body, 1, offset));
  CHECK(!world.attachAvatar(body, hat, 0, offset));   // a cycle

  world.frame(0, 64, 64);
  CHECK(near(world.nodeWorld(hat, 0).m[13], 1.5f));
  // It follows the avatar's transform and the node's pose within the same frame.
  float moved[16] = {};
  moved[0] = moved[5] = moved[10] = moved[15] = 1;
  moved[12] = 3;
  world.setAvatarTransform(body, moved);
  world.nodeTrs(body)[10 + 2] = 2;
  world.frame(1.0f / 60, 64, 64);
  const float* m = world.nodeWorld(hat, 0).m;
  CHECK(near(m[12], 3) && near(m[13], 1.5f) && near(m[14], 2));

  // A third avatar on the accessory follows both.
  const uint32_t feather = world.createAvatar(1, one, rest1);
  CHECK(world.attachAvatar(feather, hat, 0, offset));
  world.frame(1.0f / 60, 64, 64);
  CHECK(near(world.nodeWorld(feather, 0).m[13], 2.0f) && near(world.nodeWorld(feather, 0).m[12], 3));

  // Detached, it stays where it was.
  world.detachAvatar(feather);
  world.setAvatarTransform(body, offset);
  world.frame(1.0f / 60, 64, 64);
  CHECK(near(world.nodeWorld(feather, 0).m[12], 3) && near(world.nodeWorld(hat, 0).m[12], 0));
  // So does what hung on a destroyed avatar.
  world.destroyAvatar(body);
  world.frame(1.0f / 60, 64, 64);
  CHECK(near(world.nodeWorld(hat, 0).m[13], 2.0f) && near(world.nodeWorld(hat, 0).m[14], 2));
}

void testLights() {
  vrmjs::World world;
  vrm_light_desc lights[VRM_MAX_LIGHTS + 1] = {};
  for (vrm_light_desc& l : lights) l.direction[1] = -1, l.decay = 2, l.color[0] = 1;
  CHECK(!world.setLights(0, lights) && !world.setLights(VRM_MAX_LIGHTS + 1, lights));
  CHECK(world.setLights(VRM_MAX_LIGHTS, lights));
  // A spot light needs a direction and takes its cone.
  lights[2].type = VRM_LIGHT_SPOT, lights[2].innerCone = 0.2f, lights[2].outerCone = 0.5f;
  CHECK(world.setLights(3, lights));
  lights[2].direction[1] = 0;
  CHECK(!world.setLights(3, lights));
  lights[2] = lights[0];
  lights[1].direction[1] = 0;
  CHECK(!world.setLights(2, lights));  // a directional light needs a direction
  lights[1].type = VRM_LIGHT_POINT;
  CHECK(world.setLights(2, lights));   // a point light does not
  lights[1].distance = -1;
  CHECK(!world.setLights(2, lights));
  lights[1].distance = 0;
  lights[1].type = 7;
  CHECK(!world.setLights(2, lights));
  world.frame(0, 64, 64);
  const Counts c = walk(world.commands().data(), static_cast<uint32_t>(world.commands().size()));
  CHECK(c.wellFormed);
}

// Scenery: static avatars are skinned once, again when they change, and
// skipped as a whole while out of view.
void testScenery() {
  for (const uint32_t flags : {0u, uint32_t(VRM_WORLD_NO_COMPUTE)}) {
    vrmjs::World world(flags);
    const float camera[9] = {0, 0, 5, 0, 0, 0, 0.6f, 0.1f, 100};
    world.setCamera(camera);
    const int32_t parent = -1;
    const float positions[9] = {0, 0, 0, 1, 0, 0, 0, 1, 0};
    vrm_primitive_desc desc{};
    desc.vertexCount = 3;
    desc.positions = positions;
    const uint32_t actor = world.createAvatar(1, &parent, kIdentityTrs);
    CHECK(world.addPrimitive(actor, desc) != 0);
    const uint32_t room = world.createAvatar(1, &parent, kIdentityTrs);
    const float wall[9] = {0, 0, 0, 2, 0, 0, 0, 2, 0};  // its own mesh, so it never instances with the actor
    vrm_primitive_desc wallDesc{};
    wallDesc.vertexCount = 3;
    wallDesc.positions = wall;
    CHECK(world.addPrimitive(room, wallDesc) != 0);
    world.setAvatarStatic(room, true);

    auto draws = [&] {
      return walk(world.commands().data(), world.commands().size()).byOp[Op::DrawIndexed];
    };
    world.frame(0.0f, 100, 100);
    CHECK(world.lastSkinnedChunks() == 2 && draws() == 2);
    // Nothing changed: only the actor is skinned; both are drawn.
    world.frame(0.0f, 100, 100);
    CHECK(world.lastSkinnedChunks() == 1 && draws() == 2 && world.lastCulledAvatars() == 0);
    // Moving the room skins it once more.
    float matrix[16] = {};
    matrix[0] = matrix[5] = matrix[10] = matrix[15] = 1;
    matrix[12] = 0.5f;
    CHECK(world.setAvatarTransform(room, matrix));
    world.frame(0.0f, 100, 100);
    CHECK(world.lastSkinnedChunks() == 2);
    world.frame(0.0f, 100, 100);
    CHECK(world.lastSkinnedChunks() == 1);
    world.invalidateAvatar(room);
    world.frame(0.0f, 100, 100);
    CHECK(world.lastSkinnedChunks() == 2);
    // Far off to the side it is out of view: not drawn, still not skinned.
    matrix[12] = 500;
    world.setAvatarTransform(room, matrix);
    world.frame(0.0f, 100, 100);  // the frame that moves it
    world.frame(0.0f, 100, 100);
    CHECK(world.lastCulledAvatars() == 1 && draws() == 1 && world.lastDrawCallCount() == 1 && world.lastSkinnedChunks() == 1);
    // A new avatar may move buffers: everything is skinned again.
    matrix[12] = 0;
    world.setAvatarTransform(room, matrix);
    const uint32_t extra = world.createAvatar(1, &parent, kIdentityTrs);
    CHECK(world.addPrimitive(extra, desc) != 0);
    world.frame(0.0f, 100, 100);
    CHECK(world.lastSkinnedChunks() == 3 && world.lastCulledAvatars() == 0);
    world.frame(0.0f, 100, 100);
    CHECK(world.lastSkinnedChunks() == 2);
    // Hidden: neither skinned nor drawn.
    world.setAvatarVisible(room, false);
    world.frame(0.0f, 100, 100);
    CHECK(world.lastDrawCount() == 2);
    world.setAvatarVisible(room, true);
    world.frame(0.0f, 100, 100);
    CHECK(world.lastDrawCount() == 3 && world.lastSkinnedChunks() == 3);
    // Back to an ordinary avatar: skinned every frame.
    world.setAvatarStatic(room, false);
    world.frame(0.0f, 100, 100);
    world.frame(0.0f, 100, 100);
    CHECK(world.lastSkinnedChunks() == 3);
  }
}

// A large static mesh is ordered into cells, and only the cells in view are drawn.
void testSceneryCells() {
  for (const uint32_t flags : {0u, uint32_t(VRM_WORLD_NO_COMPUTE)}) {
    vrmjs::World world(flags);
    const float camera[9] = {0, 0, 5, 0, 0, 0, 0.6f, 0.1f, 100};
    world.setCamera(camera);
    const int32_t parent = -1;
    // A strip of 8192 small triangles along x, from -200 to 200.
    const uint32_t triangles = 8192;
    std::vector<float> positions(triangles * 9), uvs1(triangles * 6, 0.25f), colors(triangles * 12, 0.5f);
    for (uint32_t t = 0; t < triangles; ++t) {
      const float x = -200.0f + 400.0f * static_cast<float>(t) / triangles;
      const float tri[9] = {x, 0, 0, x + 0.04f, 0, 0, x, 0.04f, 0};
      std::memcpy(&positions[t * 9], tri, sizeof tri);
    }
    vrm_primitive_desc desc{};
    desc.vertexCount = triangles * 3;
    desc.positions = positions.data();
    const uint32_t room = world.createAvatar(1, &parent, kIdentityTrs);
    world.setAvatarStatic(room, true);
    CHECK(world.addPrimitive(room, desc) != 0);

    auto drawn = [&] {
      std::vector<uint32_t> counts;
      const uint32_t* w = world.commands().data();
      for (size_t i = 0; i < world.commands().size(); i += w[i] >> 16) {
        if ((w[i] & 0xffff) == Op::DrawIndexed) counts.push_back(w[i + 1]);
      }
      return counts;
    };
    // Four cells of 2048 triangles; the two around the origin are in view and draw as one range.
    world.frame(0.0f, 100, 100);
    CHECK(world.lastCulledCells() == 2 && drawn() == std::vector<uint32_t>{2 * 2048 * 3});
    world.frame(0.0f, 100, 100);
    CHECK(world.lastCulledCells() == 2 && world.lastSkinnedChunks() == 0);
    // Looking at the far end: one cell.
    const float end[9] = {190, 0, 5, 190, 0, 0, 0.6f, 0.1f, 100};
    world.setCamera(end);
    world.frame(0.0f, 100, 100);
    CHECK(world.lastCulledCells() == 3 && drawn() == std::vector<uint32_t>{2048 * 3});
    // Moved, the cells move with it.
    float matrix[16] = {};
    matrix[0] = matrix[5] = matrix[10] = matrix[15] = 1;
    matrix[12] = -380;
    CHECK(world.setAvatarTransform(room, matrix));
    world.frame(0.0f, 100, 100);
    CHECK(world.lastCulledCells() == 4 && drawn().empty());
    // An ordinary avatar with the same mesh is not cut up (and does not share it).
    const uint32_t meshes = world.meshCount();
    const uint32_t actor = world.createAvatar(1, &parent, kIdentityTrs);
    CHECK(world.addPrimitive(actor, desc) != 0 && world.meshCount() == meshes + 1);
    world.setCamera(camera);
    world.frame(0.0f, 100, 100);
    CHECK(drawn() == std::vector<uint32_t>{triangles * 3});

    // A second UV set and colours make a different mesh, and are written out once.
    vrm_primitive_desc painted = desc;
    painted.uvs1 = uvs1.data();
    painted.colors = colors.data();
    const uint32_t prop = world.createAvatar(1, &parent, kIdentityTrs);
    CHECK(world.addPrimitive(prop, painted) != 0 && world.meshCount() == meshes + 2);
    world.frame(0.0f, 100, 100);
    world.frame(0.0f, 100, 100);
    CHECK(world.lastDrawCount() == 3);
  }
}

void testFogAndToneMapping() {
  vrmjs::World world;
  const float color[3] = {0.5f, 0.6f, 0.7f};
  world.setFog(VRM_FOG_LINEAR, color, 2, 30, 0);
  world.setFog(VRM_FOG_LINEAR, color, 30, 2, 0);  // ignored: far before near
  world.setToneMapping(VRM_TONE_MAPPING_ACES);
  world.setToneMapping(99);  // unknown: none
  world.frame(0.0f, 64, 64);
  CHECK(world.commands().size() > 0);
}

int main() {
  CHECK(vrm_protocol_version() == kVersion);
  testMath();
  testEmptyWorld();
  testValidation();
  testSkinnedAvatar();
  testBufferGrowth();
  testMeshSharing();
  testTextureArrays();
  testPrimitiveMerging();
  testHumanoid();
  testMorphsAndExpressions();
  testMaterials();
  testRemoval();
  testSprings();
  testRigMath();
  testConstraints();
  testLookAt();
  testAnimation();
  testFirstPerson();
  testShadows();
  testSpringLod();
  testSpringPhysics();
  testSpringLinks();
  testAttachment();
  testLights();
  testScenery();
  testSceneryCells();
  testFogAndToneMapping();
  testMotionOverlay();
  testIk();
  if (failures == 0) std::printf("test_world: all checks passed\n");
  return failures == 0 ? 0 : 1;
}
