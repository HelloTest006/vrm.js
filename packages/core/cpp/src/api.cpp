#include "vrmjs/core.h"

#include <cstdlib>
#include <new>

#include "generated/protocol.h"
#include "world.h"

struct vrm_world {
  vrmjs::World impl;
};

extern "C" {

uint32_t vrm_protocol_version(void) { return vrmjs::protocol::kVersion; }

void* vrm_alloc(uint32_t size) { return std::malloc(size); }

void vrm_free(void* ptr) { std::free(ptr); }

vrm_world* vrm_world_create(void) {
  void* memory = std::malloc(sizeof(vrm_world));
  if (!memory) return nullptr;
  return new (memory) vrm_world();
}

void vrm_world_destroy(vrm_world* world) {
  if (!world) return;
  world->~vrm_world();
  std::free(world);
}

void vrm_world_frame(vrm_world* world, float dt, uint32_t width, uint32_t height) {
  world->impl.frame(dt, width, height);
}

const uint32_t* vrm_world_commands(const vrm_world* world) { return world->impl.commands().data(); }

uint32_t vrm_world_command_words(const vrm_world* world) { return world->impl.commands().size(); }

}  // extern "C"
