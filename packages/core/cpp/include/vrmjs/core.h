// VRM.js core: public C ABI.
//
// This is the whole boundary between the WASM core and its host. It is kept
// to plain C types so the host needs no binding glue. Structs passed by
// pointer contain only 4-byte fields on wasm32 (pointers included), so the
// host can fill them as plain word arrays.
//
// Handles (avatars, skins, textures, samplers, materials, primitives,
// expressions) are 1-based; 0 means failure.
//
// Functions returning a float* return a view into core memory that the host
// may read and write directly (zero-copy). It stays valid until the next
// structural call on the same avatar (add/remove) or until memory grows.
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

// Number of VRM 1.0 humanoid bones, in the order the host and core share
// (see HUMAN_BONES in @vrmjs/loader). Bone 0 is hips.
#define VRM_HUMAN_BONE_COUNT 55
// Pose buffer: a normalized rotation quaternion (xyzw) per bone, then the
// normalized hips position (xyz) and one padding float.
#define VRM_POSE_FLOATS (VRM_HUMAN_BONE_COUNT * 4 + 4)

enum {
  VRM_EXPRESSION_GROUP_OTHER = 0,
  VRM_EXPRESSION_GROUP_BLINK = 1,
  VRM_EXPRESSION_GROUP_LOOKAT = 2,
  VRM_EXPRESSION_GROUP_MOUTH = 3,
};

enum {
  VRM_OVERRIDE_NONE = 0,
  VRM_OVERRIDE_BLOCK = 1,
  VRM_OVERRIDE_BLEND = 2,
};

enum {
  VRM_COLOR_BIND_COLOR = 0,
  VRM_COLOR_BIND_EMISSION = 1,
  VRM_COLOR_BIND_SHADE = 2,
  VRM_COLOR_BIND_MATCAP = 3,
  VRM_COLOR_BIND_RIM = 4,
  VRM_COLOR_BIND_OUTLINE = 5,
};

enum {
  VRM_COLLIDER_SPHERE = 0,
  VRM_COLLIDER_CAPSULE = 1,
  VRM_COLLIDER_PLANE = 2,  // VRMC_springBone_extended_collider
};

// Floats per spring joint in the parameter view (vrm_avatar_spring_params):
// hitRadius, stiffness, gravityPower, dragForce, gravityDir xyz, padding.
#define VRM_SPRING_PARAM_FLOATS 8

typedef struct vrm_spring_collider_desc {
  uint32_t node;
  uint32_t shape;       // VRM_COLLIDER_*
  float offset[3];      // in node space
  float radius;         // sphere and capsule
  float tail[3];        // capsule tail (node space), or plane normal
  uint32_t inside;      // sphere and capsule: keep joints inside instead of outside
} vrm_spring_collider_desc;

typedef struct vrm_spring_desc {
  uint32_t jointCount;          // at least 2; every joint but the last is simulated
  const uint32_t* jointNodes;
  const float* jointParams;     // VRM_SPRING_PARAM_FLOATS per joint (the last joint's are unused)
  uint32_t colliderCount;
  const uint32_t* colliders;    // collider handles, collider groups already expanded
  int32_t center;               // node whose space the simulation runs in, or -1 for world space
} vrm_spring_desc;

enum {
  VRM_SHADING_UNLIT = 0,     // base colour x texture
  VRM_SHADING_MTOON = 1,     // VRMC_materials_mtoon 1.0
  VRM_SHADING_STANDARD = 2,  // glTF metallic-roughness (direct light + ambient)
};

enum {
  VRM_OUTLINE_NONE = 0,
  VRM_OUTLINE_WORLD = 1,   // width in world units
  VRM_OUTLINE_SCREEN = 2,  // width relative to the screen height
};

// Texture slots of a material.
enum {
  VRM_TEXTURE_BASE = 0,
  VRM_TEXTURE_SHADE = 1,           // MToon shadeMultiplyTexture
  VRM_TEXTURE_SHADING_SHIFT = 2,   // MToon shadingShiftTexture (red)
  VRM_TEXTURE_NORMAL = 3,
  VRM_TEXTURE_RIM = 4,             // MToon rimMultiplyTexture
  VRM_TEXTURE_MATCAP = 5,
  VRM_TEXTURE_EMISSIVE = 6,
  VRM_TEXTURE_OUTLINE_WIDTH = 7,   // MToon outlineWidthMultiplyTexture (green)
  VRM_TEXTURE_UV_ANIMATION_MASK = 8,  // blue
  VRM_TEXTURE_SLOTS = 9,
};

// Floats of free per-material data that custom shaders read as `user`.
#define VRM_MATERIAL_USER_FLOATS 16

typedef struct vrm_material_desc {
  float baseColor[4];      // linear RGBA multiplier
  float uvTransform[6];    // base texture: 2x3 affine, row-major: u' = r0 . (u, v, 1), v' = r1 . (u, v, 1)
  float alphaCutoff;       // VRM_ALPHA_MASK only
  uint32_t alphaMode;      // VRM_ALPHA_*
  uint32_t doubleSided;    // 0 or 1
  uint32_t depthWrite;     // blended materials only; opaque and mask always write depth
  uint32_t baseColorTexture;  // texture handle, or 0 for white
  uint32_t sampler;           // sampler handle, or 0 for the default
  int32_t renderQueueOffset;  // ordering among blended materials
  uint32_t shading;           // VRM_SHADING_*
  uint32_t shader;            // custom shader handle, or 0 for the built-in one
  // Other texture slots (VRM_TEXTURE_SHADE onwards; index 0 is unused, the
  // base texture is above): texture handle (0 = none), sampler handle
  // (0 = default) and UV transform (an all-zero transform means identity).
  uint32_t textures[VRM_TEXTURE_SLOTS];
  uint32_t samplers[VRM_TEXTURE_SLOTS];
  float uvTransforms[VRM_TEXTURE_SLOTS * 6];
  // MToon (VRMC_materials_mtoon names), and the glTF emissive.
  float shadeColor[3];
  float shadingShift;
  float shadingToony;
  float shadingShiftTextureScale;
  float giEqualization;
  float rimColor[3];       // parametricRimColorFactor
  float rimLightingMix;
  float rimFresnelPower;
  float rimLift;
  float matcapColor[3];    // matcapFactor
  float emissive[3];       // emissiveFactor
  float emissiveStrength;
  float normalScale;
  float outlineColor[3];
  float outlineLightingMix;
  float outlineWidth;
  uint32_t outlineMode;    // VRM_OUTLINE_*
  float uvAnimation[3];    // scroll x, scroll y (UV / s), rotation (rad / s)
  // VRM_SHADING_STANDARD.
  float metallic;
  float roughness;
} vrm_material_desc;

typedef struct vrm_primitive_desc {
  uint32_t node;         // node the mesh is attached to (places non-skinned primitives; keys morph weights)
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
  uint32_t indexSize;       // 2 or 4
  uint32_t morphTargetCount;
  const float* morphPositions;  // [target][vertex] x3 deltas, or null
  const float* morphNormals;    // [target][vertex] x3 deltas, or null
} vrm_primitive_desc;

typedef struct vrm_expression_desc {
  uint32_t group;           // VRM_EXPRESSION_GROUP_*
  uint32_t isBinary;
  uint32_t overrideBlink;   // VRM_OVERRIDE_*
  uint32_t overrideLookAt;
  uint32_t overrideMouth;
  uint32_t morphBindCount;
  const uint32_t* morphBindTargets;  // (node, target index) pairs
  const float* morphBindWeights;
  uint32_t colorBindCount;
  const uint32_t* colorBindMaterials;  // material handles
  const uint32_t* colorBindTypes;      // VRM_COLOR_BIND_*
  const float* colorBindValues;        // RGBA per bind
  uint32_t uvBindCount;
  const uint32_t* uvBindMaterials;     // material handles
  const float* uvBindScaleOffset;      // scale xy, offset xy per bind
} vrm_expression_desc;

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
// Removal. A material must not be used by a live primitive; the texture and
// sampler of a live material must not be removed.
VRM_API void vrm_world_remove_texture(vrm_world* world, uint32_t texture);
VRM_API void vrm_world_remove_sampler(vrm_world* world, uint32_t sampler);
VRM_API void vrm_world_remove_material(vrm_world* world, uint32_t material);

// Custom shaders: WGSL that defines one or more hook functions of the
// built-in material shader (see shaders/material.wgsl); the rest keep their
// defaults. Returns a shader handle, or 0 on invalid input. Compile errors
// surface asynchronously on the host.
VRM_API uint32_t vrm_world_create_shader(vrm_world* world, const char* hooks, uint32_t length);
// Switches a material to a custom shader (0 = built-in). Returns 0 on failure.
VRM_API uint32_t vrm_world_set_material_shader(vrm_world* world, uint32_t material, uint32_t shader);
// Sets the VRM_MATERIAL_USER_FLOATS floats a custom shader reads as `user`.
VRM_API void vrm_world_set_material_user(vrm_world* world, uint32_t material, const float* values);
// Sets a material colour (VRM_COLOR_BIND_* selects which; RGBA, alpha used
// for VRM_COLOR_BIND_COLOR only). Expressions blend from this value.
VRM_API void vrm_world_set_material_color(vrm_world* world, uint32_t material, uint32_t type, const float* rgba);

// Lighting: one directional light and an ambient term, as three.js
// DirectionalLight and AmbientLight (colour already multiplied by
// intensity). `direction` is the way the light travels.
VRM_API void vrm_world_set_light(vrm_world* world, const float* direction3, const float* color3);
VRM_API void vrm_world_set_ambient(vrm_world* world, const float* color3);

// An avatar is a node hierarchy plus the skins and primitives attached to it.
// `parents` holds -1 for roots; `trs` holds 10 floats per node:
// translation xyz, rotation quaternion xyzw, scale xyz.
VRM_API uint32_t vrm_avatar_create(vrm_world* world, uint32_t nodeCount, const int32_t* parents, const float* trs);
VRM_API void vrm_avatar_destroy(vrm_world* world, uint32_t avatar);
// Places the whole avatar in the world (column-major 4x4).
VRM_API void vrm_avatar_set_transform(vrm_world* world, uint32_t avatar, const float* matrix16);
// The avatar's local node transforms, 10 floats per node (see vrm_avatar_create).
VRM_API float* vrm_avatar_node_trs(vrm_world* world, uint32_t avatar);
// `inverseBind` holds 16 floats per joint, or is null for identity matrices.
VRM_API uint32_t vrm_avatar_add_skin(vrm_world* world, uint32_t avatar, uint32_t jointCount, const uint32_t* jointNodes,
                                     const float* inverseBind);
VRM_API uint32_t vrm_avatar_add_primitive(vrm_world* world, uint32_t avatar, const vrm_primitive_desc* desc);
// Base morph weight of a mesh node (glTF mesh/node weights, or user-set).
// Expressions add on top of it.
VRM_API void vrm_avatar_set_morph_weight(vrm_world* world, uint32_t avatar, uint32_t node, uint32_t index, float weight);

// Humanoid: `boneNodes` maps each of the VRM_HUMAN_BONE_COUNT bones to a node,
// or -1. The current node transforms are taken as the rest pose. Returns 0 on
// invalid input. Afterwards the pose buffer drives the mapped bones each frame.
VRM_API uint32_t vrm_avatar_set_humanoid(vrm_world* world, uint32_t avatar, const int32_t* boneNodes);
// The normalized pose buffer (VRM_POSE_FLOATS floats). Identity rotations and
// the rest hips position reproduce the rest pose.
VRM_API float* vrm_avatar_pose(vrm_world* world, uint32_t avatar);
// When disabled, the pose buffer is ignored and node transforms are left as
// the host writes them.
VRM_API void vrm_avatar_set_humanoid_enabled(vrm_world* world, uint32_t avatar, uint32_t enabled);

VRM_API uint32_t vrm_avatar_add_expression(vrm_world* world, uint32_t avatar, const vrm_expression_desc* desc);
// One weight per expression, in the order they were added.
VRM_API float* vrm_avatar_expression_weights(vrm_world* world, uint32_t avatar);

// Spring bones. Colliders first, then springs that reference them. The rest
// pose is the node transforms at the time of the call.
VRM_API uint32_t vrm_avatar_add_spring_collider(vrm_world* world, uint32_t avatar, const vrm_spring_collider_desc* desc);
VRM_API uint32_t vrm_avatar_add_spring(vrm_world* world, uint32_t avatar, const vrm_spring_desc* desc);
// Live joint parameters, VRM_SPRING_PARAM_FLOATS per simulated joint, in the
// order springs were added (jointCount - 1 per spring). Writable.
VRM_API float* vrm_avatar_spring_params(vrm_world* world, uint32_t avatar);
// Settles every joint against the pose of the next frame (use after teleporting).
VRM_API void vrm_avatar_reset_springs(vrm_world* world, uint32_t avatar);
VRM_API void vrm_avatar_set_springs_enabled(vrm_world* world, uint32_t avatar, uint32_t enabled);
// A force applied to every spring joint, like gravity (world units / s): wind.
VRM_API void vrm_world_set_spring_force(vrm_world* world, float x, float y, float z);
// When > 0, frames longer than `maxStep` seconds are simulated in equal
// sub-steps no longer than it. 0 (the default) steps once per frame, as
// three-vrm does.
VRM_API void vrm_world_set_spring_max_step(vrm_world* world, float maxStep);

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
