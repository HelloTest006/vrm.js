// VRM.js core: public C ABI.
//
// This is the whole boundary between the WASM core and its host. It is kept
// to plain C types so the host needs no binding glue.
#pragma once

#include <stdint.h>

#if defined(__EMSCRIPTEN__)
#define VRM_API __attribute__((used, visibility("default")))
#else
#define VRM_API
#endif

#ifdef __cplusplus
extern "C" {
#endif

typedef struct vrm_world vrm_world;

// Version of the command protocol this build emits (protocol/commands.json).
VRM_API uint32_t vrm_protocol_version(void);

// Host-side allocations inside core memory (for load-time data transfer).
VRM_API void* vrm_alloc(uint32_t size);
VRM_API void vrm_free(void* ptr);

VRM_API vrm_world* vrm_world_create(void);
VRM_API void vrm_world_destroy(vrm_world* world);

// Advances the world by `dt` seconds and rebuilds the command stream for a
// surface of `width` x `height` pixels. This is the single per-frame call.
VRM_API void vrm_world_frame(vrm_world* world, float dt, uint32_t width, uint32_t height);

// The command stream built by the last vrm_world_frame call. The pointer and
// everything the stream points at stay valid until the next frame call.
VRM_API const uint32_t* vrm_world_commands(const vrm_world* world);
VRM_API uint32_t vrm_world_command_words(const vrm_world* world);

#ifdef __cplusplus
}
#endif
