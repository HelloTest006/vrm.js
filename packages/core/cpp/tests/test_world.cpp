// Native tests of the core. No framework: each CHECK prints and counts
// failures, and the process exit code reports them.
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <vector>

#include "generated/protocol.h"
#include "linalg.h"
#include "vrmjs/core.h"
#include "world.h"

namespace {

using namespace vrmjs::protocol;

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

void testEmptyWorld() {
  vrm_world* world = vrm_world_create();
  CHECK(world != nullptr);

  vrm_world_frame(world, 1.0f / 60.0f, 800, 600);
  Counts first = walk(world);
  CHECK(first.wellFormed);
  CHECK(first.byOp[Op::CreateShader] == 1);
  CHECK(first.byOp[Op::CreateBindGroupLayout] == 2);
  CHECK(first.byOp[Op::CreatePipelineLayout] == 1);
  CHECK(first.byOp[Op::CreatePipeline] == 1);  // for the default material
  CHECK(first.byOp[Op::CreateTexture] == 1);   // white fallback
  CHECK(first.byOp[Op::BeginPass] == 1);
  CHECK(first.byOp[Op::DrawIndexed] == 0);
  CHECK(first.byOp[Op::EndPass] == 1);

  vrm_world_frame(world, 1.0f / 60.0f, 800, 600);
  Counts second = walk(world);
  CHECK(second.wellFormed);
  CHECK(second.byOp[Op::CreateShader] == 0);
  CHECK(second.byOp[Op::CreateBuffer] == 0);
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

  vrm_material_desc blended{};
  blended.baseColor[0] = blended.baseColor[1] = blended.baseColor[2] = blended.baseColor[3] = 1;
  blended.uvTransform[0] = blended.uvTransform[4] = 1;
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
  Counts counts = walk(world.commands().data(), world.commands().size());
  CHECK(counts.wellFormed);
  CHECK(counts.byOp[Op::DrawIndexed] == 2);
  CHECK(world.lastDrawCount() == 2);
  // Both primitives share one skin, so its two matrices are written once.
  CHECK(world.lastJointData().size() == 32);
  for (int i = 0; i < 32; ++i) CHECK(near(world.lastJointData()[i], (i % 16) % 5 == 0 ? 1.0f : 0.0f));

  // The opaque draw must come first even though it was added second: find
  // the material bind groups in draw order.
  {
    const uint32_t* w = world.commands().data();
    std::vector<uint32_t> materialGroups;
    for (uint32_t i = 0; i < world.commands().size(); i += w[i] >> 16) {
      if ((w[i] & 0xffff) == Op::SetBindGroup && w[i + 1] == 1) materialGroups.push_back(w[i + 2]);
    }
    CHECK(materialGroups.size() == 2);
    if (materialGroups.size() == 2) CHECK(materialGroups[0] < materialGroups[1]);  // default material created first
  }

  // Moving the avatar moves every joint matrix by the same transform.
  float moved[16] = {1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1};
  CHECK(world.setAvatarTransform(avatar, moved));
  world.frame(1.0f / 60.0f, 640, 480);
  CHECK(near(world.lastJointData()[12], 5) && near(world.lastJointData()[16 + 12], 5));
  CHECK(walk(world.commands().data(), world.commands().size()).byOp[Op::CreateBuffer] == 0);
}

void testBufferGrowth() {
  vrmjs::World world;
  // Enough single-node primitives to outgrow the initial joint and draw buffers.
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
  CHECK(counts.byOp[Op::Draw] == 300);
  CHECK(counts.byOp[Op::Destroy] >= 3);  // old joint + draw buffers and the old bind group
  world.frame(0.0f, 100, 100);
  counts = walk(world.commands().data(), world.commands().size());
  CHECK(counts.byOp[Op::Destroy] == 0 && counts.byOp[Op::CreateBuffer] == 0);
}

}  // namespace

int main() {
  CHECK(vrm_protocol_version() == kVersion);
  testMath();
  testEmptyWorld();
  testValidation();
  testSkinnedAvatar();
  testBufferGrowth();
  if (failures == 0) std::printf("test_world: all checks passed\n");
  return failures == 0 ? 0 : 1;
}
