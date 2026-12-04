// Native test of the command stream the core emits. No framework: each CHECK
// prints and counts failures, and the process exit code reports them.
#include <cstdint>
#include <cstdio>

#include "generated/protocol.h"
#include "vrmjs/core.h"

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

}  // namespace

int main() {
  CHECK(vrm_protocol_version() == kVersion);

  vrm_world* world = vrm_world_create();
  CHECK(world != nullptr);

  // First frame: resources are created, then one pass with one draw.
  vrm_world_frame(world, 1.0f / 60.0f, 800, 600);
  Counts first = walk(vrm_world_commands(world), vrm_world_command_words(world));
  CHECK(first.wellFormed);
  CHECK(first.byOp[Op::CreateBuffer] == 2);
  CHECK(first.byOp[Op::CreateShader] == 1);
  CHECK(first.byOp[Op::CreatePipeline] == 1);
  CHECK(first.byOp[Op::CreateBindGroup] == 1);
  CHECK(first.byOp[Op::WriteBuffer] == 1);
  CHECK(first.byOp[Op::BeginPass] == 1);
  CHECK(first.byOp[Op::Draw] == 1);
  CHECK(first.byOp[Op::EndPass] == 1);

  // Steady state: no resource creation, same pass.
  vrm_world_frame(world, 1.0f / 60.0f, 800, 600);
  Counts second = walk(vrm_world_commands(world), vrm_world_command_words(world));
  CHECK(second.wellFormed);
  CHECK(second.byOp[Op::CreateBuffer] == 0);
  CHECK(second.byOp[Op::CreateShader] == 0);
  CHECK(second.byOp[Op::CreatePipeline] == 0);
  CHECK(second.byOp[Op::CreateBindGroup] == 0);
  CHECK(second.byOp[Op::WriteBuffer] == 1);
  CHECK(second.byOp[Op::BeginPass] == 1);
  CHECK(second.byOp[Op::Draw] == 1);
  CHECK(second.byOp[Op::EndPass] == 1);

  // A zero-sized surface must not break the stream.
  vrm_world_frame(world, 0.0f, 0, 0);
  CHECK(walk(vrm_world_commands(world), vrm_world_command_words(world)).wellFormed);

  vrm_world_destroy(world);
  vrm_world_destroy(nullptr);

  if (failures == 0) std::printf("test_world: all checks passed\n");
  return failures == 0 ? 0 : 1;
}
