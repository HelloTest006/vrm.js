// VRM.js core: public C ABI.
//
// This is the whole boundary between the WASM core and its host. It is kept
// to plain C types so the host needs no binding glue. Structs passed by
// pointer contain only 4-byte fields on wasm32 (pointers included), so the
// host can fill them as plain word arrays.
//
// Handles (avatars, skins, textures, samplers, materials, primitives) are
// 1-based; 0 means failure.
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

enum {
  VRM_ALPHA_OPAQUE = 0,
  VRM_ALPHA_MASK = 1,
  VRM_ALPHA_BLEND = 2,
};

typedef struct vrm_material_desc {
  float baseColor[4];      // linear RGBA multiplier
  float uvTransform[6];    // 2x3 affine, row-major: u' = r0 . (u, v, 1), v' = r1 . (u, v, 1)
  float alphaCutoff;       // VRM_ALPHA_MASK only
  uint32_t alphaMode;      // VRM_ALPHA_*
  uint32_t doubleSided;    // 0 or 1
  uint32_t depthWrite;     // blended materials only; opaque and mask always write depth
  uint32_t baseColorTexture;  // texture handle, or 0 for white
  uint32_t sampler;           // sampler handle, or 0 for the default
  int32_t renderQueueOffset;  // ordering among blended materials
} vrm_material_desc;

typedef struct vrm_primitive_desc {
  uint32_t node;         // node that places a non-skinned primitive
  uint32_t skin;         // skin handle from vrm_avatar_add_skin, or 0 for none
  uint32_t material;     // material handle, or 0 for the default material
  uint32_t vertexCount;
  const float* positions;   // x3 per vertex (required)
  const float* normals;     // x3 per vertex, or null
  const float* uvs;         // x2 per vertex, or null
  const uint16_t* joints;   // x4 per vertex (required when skinned)
  const float* weights;     // x4 per vertex (required when skinned)
  uint32_t indexCount;
  const void* indices;      // uint16 or uint32 indices, or null for non-indexed
  uint32_t indexSize;    // 2 or 4
} vrm_primitive_desc;

// Version of the command protocol this build emits (protocol/commands.json).
VRM_API uint32_t vrm_protocol_version(void);

// Host-side allocations inside core memory (for load-time data transfer).
VRM_API void* vrm_alloc(uint32_t size);
VRM_API void vrm_free(void* ptr);

VRM_API vrm_world* vrm_world_create(void);
VRM_API void vrm_world_destroy(vrm_world* world);

// Camera: eye xyz, target xyz, vertical field of view (radians), near, far.
VRM_API void vrm_world_set_camera(vrm_world* world, const float* params9);
VRM_API void vrm_world_set_clear_color(vrm_world* world, float r, float g, float b, float a);

// A texture from a host image registered under `imageSlot`, or, when the slot
// is 0, from `width * height` RGBA8 pixels at `data` (copied).
VRM_API uint32_t vrm_world_add_texture(vrm_world* world, uint32_t imageSlot, const void* data, uint32_t width,
                                       uint32_t height, uint32_t format, uint32_t flags);
VRM_API uint32_t vrm_world_add_sampler(vrm_world* world, uint32_t magFilter, uint32_t minFilter,
                                       uint32_t mipmapFilter, uint32_t addressU, uint32_t addressV);
VRM_API uint32_t vrm_world_add_material(vrm_world* world, const vrm_material_desc* desc);

// An avatar is a node hierarchy plus the skins and primitives attached to it.
// `parents` holds -1 for roots; `trs` holds 10 floats per node:
// translation xyz, rotation quaternion xyzw, scale xyz.
VRM_API uint32_t vrm_avatar_create(vrm_world* world, uint32_t nodeCount, const int32_t* parents, const float* trs);
// Places the whole avatar in the world (column-major 4x4).
VRM_API void vrm_avatar_set_transform(vrm_world* world, uint32_t avatar, const float* matrix16);
// `inverseBind` holds 16 floats per joint, or is null for identity matrices.
VRM_API uint32_t vrm_avatar_add_skin(vrm_world* world, uint32_t avatar, uint32_t jointCount, const uint32_t* jointNodes,
                                     const float* inverseBind);
VRM_API uint32_t vrm_avatar_add_primitive(vrm_world* world, uint32_t avatar, const vrm_primitive_desc* desc);

// Advances the world by `dt` seconds and rebuilds the command stream for a
// surface of `width` x `height` pixels. This is the single per-frame call.
VRM_API void vrm_world_frame(vrm_world* world, float dt, uint32_t width, uint32_t height);

// The command stream built by the last vrm_world_frame call. The pointer and
// everything the stream points at stay valid until the next call into the world.
VRM_API const uint32_t* vrm_world_commands(const vrm_world* world);
VRM_API uint32_t vrm_world_command_words(const vrm_world* world);

#ifdef __cplusplus
}
#endif
