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
// hitRadius, stiffness, gravityPower, dragForce, gravityDir xyz, maxAngle
// (radians the bone may turn from its rest direction; 0, the default, is no
// limit).
#define VRM_SPRING_PARAM_FLOATS 8

// Spring physics beyond three-vrm's (vrm_avatar_set_spring_flags). All off
// by default: the default motion is three-vrm's, step for step.
enum {
  // The same motion at any frame rate (three-vrm's is tuned per frame, so it
  // changes with the frame rate); identical to three-vrm at 60 Hz.
  VRM_SPRING_TIME_CORRECTED = 1,
  // Whole bones collide with sphere and capsule colliders, not only their
  // tails: long hair and skirts do not sink into the body between joints.
  VRM_SPRING_BONE_COLLISION = 2,
};

enum {
  VRM_LIGHT_DIRECTIONAL = 0,  // three.js DirectionalLight
  VRM_LIGHT_POINT = 1,        // three.js PointLight
  VRM_LIGHT_SPOT = 2,         // three.js SpotLight (no shadow)
};
#define VRM_MAX_LIGHTS 16

enum {
  VRM_FOG_NONE = 0,
  VRM_FOG_LINEAR = 1,  // three.js Fog: none before `near`, full at `far`
  VRM_FOG_EXP2 = 2,    // three.js FogExp2
};

enum {
  VRM_TONE_MAPPING_NONE = 0,  // clamp
  VRM_TONE_MAPPING_REINHARD = 1,
  VRM_TONE_MAPPING_CINEON = 2,
  VRM_TONE_MAPPING_ACES = 3,
  VRM_TONE_MAPPING_AGX = 4,
  VRM_TONE_MAPPING_NEUTRAL = 5,  // Khronos PBR Neutral
};

typedef struct vrm_light_desc {
  uint32_t type;       // VRM_LIGHT_*
  // The way the light travels. A point light shines every way; for the key
  // light this is the direction its shadow map is rendered along.
  float direction[3];
  float position[3];   // point lights
  float color[3];      // linear, already multiplied by intensity
  float distance;      // point and spot lights: where the light fades out (0: never)
  float decay;         // point and spot lights: falloff exponent (2 is physical)
  float innerCone;     // spot lights: half angle (radians) inside which the light is full
  float outerCone;     // spot lights: half angle at which it ends
} vrm_light_desc;

typedef struct vrm_spring_collider_desc {
  uint32_t node;
  uint32_t shape;       // VRM_COLLIDER_*
  float offset[3];      // in node space
  float radius;         // sphere and capsule
  float tail[3];        // capsule tail (node space), or plane normal
  uint32_t inside;      // sphere and capsule: keep joints inside instead of outside
} vrm_spring_collider_desc;

typedef struct vrm_spring_desc {
  uint32_t jointCount;          // at least 2 (1 with tailLength); every joint but the last is simulated
  const uint32_t* jointNodes;
  const float* jointParams;     // VRM_SPRING_PARAM_FLOATS per joint (the last joint's are unused)
  uint32_t colliderCount;
  const uint32_t* colliders;    // collider handles, collider groups already expanded
  int32_t center;               // node whose space the simulation runs in, or -1 for world space
  // When > 0, the last joint is simulated too, its tail this far along the
  // direction of its own local translation (VRM 0.x leaf bones: 0.07).
  float tailLength;
} vrm_spring_desc;

enum {
  VRM_SHADING_UNLIT = 0,     // base colour x texture
  VRM_SHADING_MTOON = 1,     // VRMC_materials_mtoon 1.0
  VRM_SHADING_STANDARD = 2,  // glTF metallic-roughness (lights, ambient and the environment)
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
  // VRM_SHADING_STANDARD reuses the MToon-only slots.
  VRM_TEXTURE_LIGHTMAP = 4,            // baked light (rgb), usually on the second UV set
  VRM_TEXTURE_METALLIC_ROUGHNESS = 1,  // glTF: roughness green, metallic blue
  VRM_TEXTURE_OCCLUSION = 2,           // glTF: red
  VRM_TEXTURE_CLEARCOAT = 5,           // KHR_materials_clearcoat: clearcoat red, its roughness green (see textureChannels)
  VRM_TEXTURE_SPECULAR = 8,            // KHR_materials_specular: colour rgb (sRGB), strength alpha (see textureChannels)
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
  float occlusionStrength;  // scales the occlusion texture's effect on ambient light
  // VRM_SHADING_STANDARD, beyond metallic-roughness (as three.js
  // MeshPhysicalMaterial). Their textures: VRM_TEXTURE_CLEARCOAT and
  // VRM_TEXTURE_SPECULAR, with `textureChannels`.
  float ior;                 // KHR_materials_ior; 0 means the default, 1.5
  uint32_t specularEnabled;  // KHR_materials_specular; when 0: factor 1, white
  float specular;            // specularFactor
  float specularColor[3];    // specularColorFactor, linear
  float clearcoat;           // KHR_materials_clearcoat clearcoatFactor (0 = none)
  float clearcoatRoughness;
  // Bit per texture slot: set when the slot is sampled with the second UV
  // set (TEXCOORD_1) instead of the first.
  uint32_t texCoords;
  float lightmapIntensity;   // VRM_SHADING_STANDARD: scales VRM_TEXTURE_LIGHTMAP
  // VRM_SHADING_STANDARD: which channels of the clearcoat and specular
  // textures hold something (VRM_CHANNEL_*); a file may give either half of
  // each in a texture and the other as a factor only.
  uint32_t textureChannels;
} vrm_material_desc;

#define VRM_CHANNEL_CLEARCOAT 1            // VRM_TEXTURE_CLEARCOAT's red
#define VRM_CHANNEL_CLEARCOAT_ROUGHNESS 2  // ... and green
#define VRM_CHANNEL_SPECULAR_COLOR 4       // VRM_TEXTURE_SPECULAR's rgb
#define VRM_CHANNEL_SPECULAR 8             // ... and alpha

// Image-based lighting: light arriving from all around, which standard
// materials reflect (blurred by their roughness) and every lit material
// receives as diffuse light. Either a gradient (sky above, horizon, ground
// below) or an equirectangular image.
typedef struct vrm_environment_desc {
  float sky[3];      // linear
  float horizon[3];
  float ground[3];
  float intensity;   // 0 (the default) turns the environment off
  // An equirectangular image instead of the gradient: a texture added with
  // mips and not yet drawn with (set it before the next frame). 0 = none.
  // The texture becomes the environment's: do not use it in materials.
  uint32_t texture;
  float rotation;    // radians about +Y
  // The environment drawn behind everything, as the backdrop: its
  // brightness (0, the default: not drawn; independent of `intensity`) and
  // how blurred it is (0 sharp to 1).
  float background;
  float backgroundBlur;
} vrm_environment_desc;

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
  uint32_t firstPerson;         // VRM_FIRST_PERSON_*
  const float* uvs1;        // second UV set, x2 per vertex, or null
  const float* colors;      // vertex colours, linear RGBA x4 per vertex, or null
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

// First-person annotations of a primitive (VRMC_vrm firstPerson), and the
// avatar view modes that use them.
enum {
  VRM_FIRST_PERSON_BOTH = 0,
  VRM_FIRST_PERSON_FIRST_ONLY = 1,
  VRM_FIRST_PERSON_THIRD_ONLY = 2,
  // Skinned: the first-person view drops triangles weighted to the head or
  // below it. Not skinned: third person only when attached under the head.
  // Needs the humanoid (vrm_avatar_set_humanoid) before the primitive.
  VRM_FIRST_PERSON_AUTO = 3,
};

enum {
  VRM_VIEW_ALL = 0,           // ignore annotations: draw everything (default)
  VRM_VIEW_FIRST_PERSON = 1,  // the avatar is the camera's own body
  VRM_VIEW_THIRD_PERSON = 2,
};

// Node constraints (VRMC_node_constraint 1.0).
enum {
  VRM_CONSTRAINT_ROLL = 0,
  VRM_CONSTRAINT_AIM = 1,
  VRM_CONSTRAINT_ROTATION = 2,
};

typedef struct vrm_constraint_desc {
  uint32_t type;         // VRM_CONSTRAINT_*
  uint32_t source;       // node
  uint32_t destination;  // node
  // Roll: 0 X, 1 Y, 2 Z. Aim: 0 +X, 1 -X, 2 +Y, 3 -Y, 4 +Z, 5 -Z. Unused for rotation.
  uint32_t axis;
  float weight;
} vrm_constraint_desc;

// Look-at (VRMC_vrm lookAt).
enum {
  VRM_LOOK_AT_BONE = 0,        // rotates leftEye / rightEye
  VRM_LOOK_AT_EXPRESSION = 1,  // drives lookUp / lookDown / lookLeft / lookRight
};

typedef struct vrm_look_at_desc {
  uint32_t type;           // VRM_LOOK_AT_*
  float offsetFromHeadBone[3];
  float faceFront[3];      // (0, 0, 1) for VRM 1.0
  // (inputMaxValue, outputScale) for horizontalInner, horizontalOuter,
  // verticalDown, verticalUp.
  float rangeMaps[8];
  // Expression handles for lookUp, lookDown, lookLeft, lookRight (0 = none).
  uint32_t expressions[4];
} vrm_look_at_desc;

// Directional light shadows, as three.js DirectionalLightShadow with
// PCFShadowMap: an orthographic depth map rendered from the light, sampled
// with filtered comparisons (shadowRadius in texels). MToon multiplies the
// shadow into its shading term; the standard model into its direct light.
typedef struct vrm_shadow_desc {
  uint32_t enabled;
  uint32_t mapSize;     // texels per side (clamped to 16..8192)
  float bias;           // added to the receiver's depth (0..1 depth units), usually small and negative
  float normalBias;     // receiver offset along its normal, world units
  float radius;         // filter radius in texels
  float intensity;      // 0 = no darkening, 1 = full
  // 1: fit the light's view to the casting avatars every frame (the
  // camera fields below are ignored). 0: use the camera fields.
  uint32_t fit;
  float target[3];      // the light camera looks at this point...
  float distance;       // ...from this far back along the light direction
  float bounds[4];      // orthographic left, right, bottom, top
  float near;
  float far;
} vrm_shadow_desc;

// Spring bone level of detail. Each frame an avatar gets a level from how
// large it appears (its bounding sphere's radius over the camera distance
// times tan(fovY / 2), roughly the fraction of the screen height it covers):
//   0  simulated every frame          (size >= thresholds[0])
//   1  every 2nd frame                (size >= thresholds[1])
//   2  every 4th frame                (size >= thresholds[2])
//   3  frozen: joints keep their last rotation and follow their parents
// Skipped frames bank their time for the next step. Avatars on the same
// level are staggered across frames. A frozen avatar's joints settle
// against the pose when it simulates again.
enum {
  VRM_SPRING_LOD_FULL = 0,
  VRM_SPRING_LOD_HALF = 1,
  VRM_SPRING_LOD_QUARTER = 2,
  VRM_SPRING_LOD_FROZEN = 3,
  VRM_SPRING_LOD_AUTO = -1,  // per-avatar override: use the world's rule
};

typedef struct vrm_spring_lod_desc {
  uint32_t enabled;       // 0: every avatar simulates every frame (the default)
  float thresholds[3];    // decreasing screen sizes for levels 0, 1 and 2
  uint32_t offscreen;     // 1: avatars outside the view use at most level 2
} vrm_spring_lod_desc;

// Look-at state view (vrm_avatar_look_at), degrees:
//   [0] yaw, [1] pitch           input, used when [5] is 0
//   [2..4] target xyz            world space, used when [5] is 1
//   [5] use target               0 or 1
//   [6] applied yaw, [7] applied pitch  output of the last frame
#define VRM_LOOK_AT_FLOATS 8

// Animation channels: humanoid bone rotations (normalized, as the pose
// buffer), the normalized hips position, the look-at rotation (yaw from
// Euler 'YXZ' y, pitch from x) and expression weights.
enum {
  VRM_CHANNEL_BONE = 0,  // + bone index (VRM_HUMAN_BONE_COUNT channels)
  VRM_CHANNEL_HIPS_POSITION = VRM_HUMAN_BONE_COUNT,
  VRM_CHANNEL_LOOK_AT = VRM_HUMAN_BONE_COUNT + 1,
  VRM_CHANNEL_EXPRESSION = VRM_HUMAN_BONE_COUNT + 2,  // + clip expression index
};

enum {
  VRM_INTERPOLATION_LINEAR = 0,
  VRM_INTERPOLATION_STEP = 1,
  VRM_INTERPOLATION_CUBICSPLINE = 2,
};

typedef struct vrm_track_desc {
  uint32_t channel;        // VRM_CHANNEL_*
  uint32_t interpolation;  // VRM_INTERPOLATION_*
  uint32_t keyCount;
  const float* times;      // ascending seconds
  // Per key: 4 floats (quaternion) for rotations, 3 for the hips position, 1
  // for expressions; three times that for cubic splines (in-tangent, value,
  // out-tangent, as glTF stores them).
  const float* values;
} vrm_track_desc;

typedef struct vrm_clip_desc {
  uint32_t trackCount;
  const vrm_track_desc* tracks;
  // Rest hips height of the animation's rig: hips positions are scaled by
  // the avatar's rest hips height over this (0 = no scaling).
  float restHipsY;
  // Expression channels the clip uses (bound to avatar expressions per action).
  uint32_t expressionCount;
  // Length in seconds (loops wrap at it); 0 = the end of the longest track.
  float duration;
} vrm_clip_desc;

// Action state view (vrm_avatar_actions), per action:
//   [0] time (s), [1] speed (0 = paused), [2] weight, [3] loop (1 repeat, 0 hold the end)
//   [4] fade target weight, [5] fade rate (weight per second, 0 = no fade):
//       the weight moves towards the target each frame, then the rate resets to 0
#define VRM_ACTION_FLOATS 6

// Version of the command protocol this build emits (protocol/commands.json).
VRM_API uint32_t vrm_protocol_version(void);

// Host-side allocations inside core memory (for load-time data transfer).
VRM_API void* vrm_alloc(uint32_t size);
VRM_API void vrm_free(void* ptr);

VRM_API vrm_world* vrm_world_create(void);
// World flags. VRM_WORLD_NO_COMPUTE: for backends without compute shaders
// (WebGL2). The joint palette and morphs are computed on the CPU and
// vertices are skinned in feedback passes instead of compute passes.
#define VRM_WORLD_NO_COMPUTE 1u
VRM_API vrm_world* vrm_world_create_with(uint32_t flags);
VRM_API void vrm_world_destroy(vrm_world* world);

// Camera: eye xyz, target xyz, vertical field of view (radians), near, far.
VRM_API void vrm_world_set_camera(vrm_world* world, const float* params9);
VRM_API void vrm_world_set_clear_color(vrm_world* world, float r, float g, float b, float a);

// A texture from a host image registered under `imageSlot`, or, when the slot
// is 0, from `width * height` RGBA8 pixels at `data` (copied). Half float
// textures (RGBA16F, for an environment map) come from the host only, with
// their whole mip chain (the HasMips flag), and are not for materials.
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
// All lights at once (1 to VRM_MAX_LIGHTS; replaces vrm_world_set_light).
// The first is the key light, the one that casts the shadow. Returns 0 on
// invalid input.
VRM_API uint32_t vrm_world_set_lights(vrm_world* world, uint32_t count, const vrm_light_desc* lights);
// A hemisphere light, as three.js HemisphereLight pointing up: surfaces
// facing up get `sky3`, facing down `ground3` (both already multiplied by
// intensity), blended in between. Added to the ambient light.
VRM_API void vrm_world_set_hemisphere(vrm_world* world, const float* sky3, const float* ground3);
// Scales the lit colour before it is encoded for display. Default 1.
VRM_API void vrm_world_set_exposure(vrm_world* world, float exposure);
// Fog (VRM_FOG_*): surfaces fade to `color3` (sRGB, like the clear colour)
// with distance from the camera. Linear fog uses `near` and `far`, EXP2 `density`.
VRM_API void vrm_world_set_fog(vrm_world* world, uint32_t mode, const float* color3, float near, float far, float density);
// How bright colours are brought into range (VRM_TONE_MAPPING_*), after the exposure.
VRM_API void vrm_world_set_tone_mapping(vrm_world* world, uint32_t mode);
// Returns 0 on invalid input.
VRM_API uint32_t vrm_world_set_environment(vrm_world* world, const vrm_environment_desc* desc);
// Post-processing: effects over the finished picture. While enabled, the
// scene is drawn into a texture first, and passes over it produce what the
// canvas shows. Everything at its neutral value costs one extra pass.
typedef struct vrm_post_desc {
  uint32_t enabled;
  float bloomStrength;   // 0: no bloom (and none of its passes)
  float bloomThreshold;  // how bright (0-1, as displayed) a pixel must be to glow
  float bloomRadius;     // 0-1: how far the glow spreads
  float vignette;        // 0-1: how much the corners darken
  float vignetteRadius;  // 0-1: where the darkening starts (1: the corners)
  float brightness;      // 1: unchanged
  float contrast;        // 1: unchanged
  float saturation;      // 1: unchanged, 0: grey
  float tint[3];         // multiplied in; 1, 1, 1: unchanged
  float grain;           // 0: none
} vrm_post_desc;
// Returns 0 on invalid input.
VRM_API uint32_t vrm_world_set_post(vrm_world* world, const vrm_post_desc* desc);
// Diffuse light for the environment's map, in place of its blurriest mip
// level: nine RGB coefficients (27 floats), the light a matte white surface
// facing n = (x, y, z) reflects being c0 + c1 y + c2 z + c3 x + c4 xy + c5 yz
// + c6 (3z^2 - 1) + c7 xz + c8 (x^2 - y^2), in the map's own space. For maps
// whose mip chain was blurred by roughness on the host (VRM_TEXTURE_HAS_MIPS).
// NULL goes back to the mip level.
VRM_API void vrm_world_set_environment_sh(vrm_world* world, const float* sh27);
// A flat image drawn behind everything, in place of the environment's
// backdrop (which keeps lighting the scene): shown as it is, untouched by
// exposure and tone mapping. `texture`: an sRGB texture no material uses,
// set before the next frame is rendered; 0 takes the image away.
#define VRM_BACKDROP_COVER 0    // fills the view, cropping what overflows
#define VRM_BACKDROP_CONTAIN 1  // all of the image; the clear colour around it
#define VRM_BACKDROP_FILL 2     // stretched to the view
VRM_API uint32_t vrm_world_set_backdrop(vrm_world* world, uint32_t texture, uint32_t fit);
// Configures the light's shadow map. Returns 0 on invalid input.
VRM_API uint32_t vrm_world_set_shadow(vrm_world* world, const vrm_shadow_desc* desc);
// The light's view-projection of the last frame (16 floats, column-major,
// WebGPU clip space), or null when no shadow map was rendered.
VRM_API const float* vrm_world_shadow_matrix(vrm_world* world);
// Whether the avatar's meshes cast and receive shadows (both by default).
VRM_API void vrm_avatar_set_shadow(vrm_world* world, uint32_t avatar, uint32_t cast, uint32_t receive);
// Scenery (rooms, props): a static avatar is posed and skinned once and
// then costs nothing per frame beyond its draws, which are skipped while
// it is out of view. Moving it (vrm_avatar_set_transform) updates it;
// after writing its node transforms or morph weights call
// vrm_avatar_invalidate. Animations, springs and look-at do not run on it.
VRM_API void vrm_avatar_set_static(vrm_world* world, uint32_t avatar, uint32_t is_static);
VRM_API void vrm_avatar_invalidate(vrm_world* world, uint32_t avatar);
// Hidden avatars are neither skinned nor drawn (visible by default).
VRM_API void vrm_avatar_set_visible(vrm_world* world, uint32_t avatar, uint32_t visible);
// Last frame: vertex chunks (primitives without compute) skinned, and
// static avatars skipped because they were out of view.
VRM_API uint32_t vrm_world_skinned_chunks(vrm_world* world);
VRM_API uint32_t vrm_world_culled_avatars(vrm_world* world);
// Parts of static avatars (cells of their meshes) skipped as out of view in the last frame.
VRM_API uint32_t vrm_world_culled_cells(vrm_world* world);
// Draw calls of the last frame's main pass.
VRM_API uint32_t vrm_world_draw_calls(vrm_world* world);

// An avatar is a node hierarchy plus the skins and primitives attached to it.
// `parents` holds -1 for roots; `trs` holds 10 floats per node:
// translation xyz, rotation quaternion xyzw, scale xyz.
VRM_API uint32_t vrm_avatar_create(vrm_world* world, uint32_t nodeCount, const int32_t* parents, const float* trs);
VRM_API void vrm_avatar_destroy(vrm_world* world, uint32_t avatar);
// Places the whole avatar in the world (column-major 4x4). It must be affine
// (bottom row 0 0 0 1), as any translation, rotation and scale is.
VRM_API void vrm_avatar_set_transform(vrm_world* world, uint32_t avatar, const float* matrix16);
// Attaches an avatar to a node of another (an accessory on a bone): from now
// on its transform is the node's world matrix times `matrix16` (column-major,
// affine), following the parent's final pose of each frame, spring bones
// included. The attached avatar keeps its own nodes, springs and materials.
// Returns 0 on invalid input (unknown avatar or node, or a cycle).
VRM_API uint32_t vrm_avatar_attach(vrm_world* world, uint32_t avatar, uint32_t parent, uint32_t node,
                                  const float* matrix16);
// Detaches it again; it stays where it was last. Destroying a parent
// detaches what is attached to it.
VRM_API void vrm_avatar_detach(vrm_world* world, uint32_t avatar);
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

// The motion overlay: what is laid over the pose, look-at and expressions
// after the animations have been mixed (for motion that comes from outside:
// tracking, procedural layers). The host writes it; all zeros (with identity
// quaternions) changes nothing. Layout, in floats:
//   per bone (VRM_HUMAN_BONE_COUNT of them), VRM_MOTION_BONE_FLOATS:
//     a rotation (xyzw) and the weight (0-1) it replaces the bone's with,
//     then a rotation (xyzw) turned on top of the result (the bone's own axes)
//   VRM_MOTION_HIPS: a position and its weight, then an offset added
//   VRM_MOTION_LOOK: yaw and pitch in degrees, and their weight, then a
//     yaw and pitch added
//   VRM_MOTION_EXPRESSIONS, VRM_MOTION_EXPRESSION_FLOATS per expression:
//     a value and its weight, then a value added
// The pointer stays valid until the avatar gains an expression or is
// removed. Null for an unknown avatar.
#define VRM_MOTION_BONE_FLOATS 9
#define VRM_MOTION_HIPS (VRM_HUMAN_BONE_COUNT * VRM_MOTION_BONE_FLOATS)
#define VRM_MOTION_LOOK (VRM_MOTION_HIPS + 7)
#define VRM_MOTION_EXPRESSIONS (VRM_MOTION_LOOK + 5)
#define VRM_MOTION_EXPRESSION_FLOATS 3
VRM_API float* vrm_avatar_motion_overlay(vrm_world* world, uint32_t avatar);
// The same for any node, humanoid bone or not (a tail, ears), in the node's
// own local space: `count` entries of VRM_NODE_MOTION_FLOATS, each a node
// index (as a float), a rotation (xyzw) and the weight it replaces the
// node's with, then a rotation (xyzw) turned on top. Applied each frame
// after the humanoid pose and the gaze, before constraints and springs; the
// node's own transform (vrm_avatar_node_trs) is left as it was. The buffer
// is zeroed when the count changes; 0 frees it. Valid until called again.
#define VRM_NODE_MOTION_FLOATS 10
VRM_API float* vrm_avatar_node_motion(vrm_world* world, uint32_t avatar, uint32_t count);

// Where the avatar's nodes are in the world as of the last frame: 16 floats
// (a column-major matrix) per node. Read only; valid until the avatar or
// the world's memory changes.
VRM_API const float* vrm_avatar_node_worlds(vrm_world* world, uint32_t avatar);
// A world-space box around the avatar's meshes in the pose of the last
// frame: min xyz, max xyz. Made of a sphere per joint, so it is a little
// generous. Returns 0 (and leaves `out6` alone) when the avatar draws nothing.
VRM_API uint32_t vrm_avatar_bounds(vrm_world* world, uint32_t avatar, float* out6);

// Inverse kinematics for the four limbs of a humanoid (left hand, right
// hand, left foot, right foot, in that order): the end of the limb is
// brought to a point by turning the two bones above it, on top of whatever
// pose the frame arrived at. VRM_IK_FLOATS per limb:
//   0-2   where the hand or foot should be, in world space
//   3     weight, 0 (off) to 1
//   4-6   a point the elbow or knee leans towards, in world space
//   7     its weight
//   8-11  the world rotation of the hand or foot (xyzw)
//   12    its weight; at 0 the hand or foot keeps the direction it had
//   13    feet: the height of a floor, in world space
//   14    feet: its weight; a foot below the floor is lifted onto it
// Applied each frame after the pose, the gaze and node motion, before
// constraints and springs. Zeroed (off) at first; null without a humanoid.
#define VRM_IK_LIMBS 4
#define VRM_IK_FLOATS 16
VRM_API float* vrm_avatar_ik(vrm_world* world, uint32_t avatar);
// What the last frame applied, after animations and the motion overlay: the
// pose (VRM_POSE_FLOATS, as vrm_avatar_pose) and the expression values (one
// per expression, before binary snapping and overrides). Read only.
VRM_API const float* vrm_avatar_final_pose(vrm_world* world, uint32_t avatar);
VRM_API const float* vrm_avatar_final_expressions(vrm_world* world, uint32_t avatar);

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
// Wind on every spring joint, relative to what holds each bone (its
// stiffness and gravity, shared over its chain): a wind of length 1 across
// a chain leans its tip about 45 degrees on any model. Turbulence applies.
VRM_API void vrm_world_set_spring_wind(vrm_world* world, float x, float y, float z);
// Gusts: the spring force varies in space and time by up to `strength` times
// its size (0, the default, is a steady force), `frequency` times a second,
// in cells of 1 / `scale` metres.
VRM_API void vrm_world_set_spring_turbulence(vrm_world* world, float strength, float frequency, float scale);
// Cloth: ties two of the avatar's springs (handles from vrm_avatar_add_spring)
// together side by side, joint by joint down their length: the tied joints'
// tails are kept from moving further apart than they are at rest, so the
// chains of a skirt or a coat move as one sheet instead of spreading apart.
// `stiffness` 0-1. Returns 0 on invalid input.
VRM_API uint32_t vrm_avatar_link_springs(vrm_world* world, uint32_t avatar, uint32_t springA, uint32_t springB, float stiffness);
VRM_API void vrm_avatar_clear_spring_links(vrm_world* world, uint32_t avatar);
// VRM_SPRING_* bits for the avatar's springs.
VRM_API void vrm_avatar_set_spring_flags(vrm_world* world, uint32_t avatar, uint32_t flags);
// When > 0, frames longer than `maxStep` seconds are simulated in equal
// sub-steps no longer than it. 0 (the default) steps once per frame, as
// three-vrm does.
VRM_API void vrm_world_set_spring_max_step(vrm_world* world, float maxStep);
// Primitive merging, on by default: an avatar's opaque and masked primitives
// whose materials share pipelines and textures (texture arrays make that
// common) draw as one indexed draw, each vertex carrying its own material.
// Avatars loaded from the same model share the merged index lists, so
// merged draws still instance across avatars. Turn it off to keep one draw
// per primitive (e.g. to sort or cull primitives individually).
VRM_API void vrm_world_set_merging(vrm_world* world, uint32_t enabled);
// Profiling aid: puts the joint palette, morph and skin dispatches in
// separate compute passes, so GPU pass timestamps attribute each. Off by
// default (one pass is cheaper).
VRM_API void vrm_world_set_profiling(vrm_world* world, uint32_t enabled);
// Spring level of detail (see vrm_spring_lod_desc). Returns 0 on invalid input.
VRM_API uint32_t vrm_world_set_spring_lod(vrm_world* world, const vrm_spring_lod_desc* desc);
// Pins an avatar to a level (VRM_SPRING_LOD_*), or VRM_SPRING_LOD_AUTO.
// Applies whether or not the world's LOD is enabled.
VRM_API void vrm_avatar_set_spring_lod(vrm_world* world, uint32_t avatar, int32_t level);
// The level the avatar's springs ran at in the last frame.
VRM_API uint32_t vrm_avatar_spring_lod(vrm_world* world, uint32_t avatar);

// Which primitives draw, by their first-person annotation (VRM_VIEW_*).
VRM_API void vrm_avatar_set_view(vrm_world* world, uint32_t avatar, uint32_t view);

// Node constraints, applied after the pose and look-at, before spring bones.
// The rest state is the node transforms at the time of the call.
VRM_API uint32_t vrm_avatar_add_constraint(vrm_world* world, uint32_t avatar, const vrm_constraint_desc* desc);
// Live constraint weights, one per constraint in the order added. Writable.
VRM_API float* vrm_avatar_constraint_weights(vrm_world* world, uint32_t avatar);
VRM_API void vrm_avatar_set_constraints_enabled(vrm_world* world, uint32_t avatar, uint32_t enabled);

// Look-at. Needs the humanoid (and leftEye / rightEye for the bone type).
// Returns 0 on invalid input.
VRM_API uint32_t vrm_avatar_set_look_at(vrm_world* world, uint32_t avatar, const vrm_look_at_desc* desc);
// The look-at state (VRM_LOOK_AT_FLOATS floats), writable.
VRM_API float* vrm_avatar_look_at(vrm_world* world, uint32_t avatar);
VRM_API void vrm_avatar_set_look_at_enabled(vrm_world* world, uint32_t avatar, uint32_t enabled);

// Animation clips are shared by every avatar in the world. Returns a clip
// handle, or 0 on invalid input.
VRM_API uint32_t vrm_world_add_clip(vrm_world* world, const vrm_clip_desc* desc);
// Actions playing the clip stop affecting their avatars.
VRM_API void vrm_world_remove_clip(vrm_world* world, uint32_t clip);
VRM_API float vrm_world_clip_duration(vrm_world* world, uint32_t clip);
// Plays a clip on an avatar. `expressionMap` maps each of the clip's
// expression channels to an avatar expression handle (0 = unbound); it may
// be null when the clip has none. Actions blend as three.js AnimationMixer
// actions do, from the pose, expression weights and look-at the host set.
// Returns an action handle (time 0, speed 1, weight 1, looping), or 0.
VRM_API uint32_t vrm_avatar_add_action(vrm_world* world, uint32_t avatar, uint32_t clip, const uint32_t* expressionMap,
                                       uint32_t expressionMapCount);
VRM_API void vrm_avatar_remove_action(vrm_world* world, uint32_t avatar, uint32_t action);
// Action states, VRM_ACTION_FLOATS per action handle (handle h at (h - 1) *
// VRM_ACTION_FLOATS). Writable; time advances by dt * speed every frame.
VRM_API float* vrm_avatar_actions(vrm_world* world, uint32_t avatar);

// Advances the world by `dt` seconds and rebuilds the command stream for a
// surface of `width` x `height` pixels. This is the single per-frame call.
VRM_API void vrm_world_frame(vrm_world* world, float dt, uint32_t width, uint32_t height);
// Builds a command stream with only the resource creation pending since the
// last frame or flush (buffers, textures, pipelines), without stepping or
// drawing anything. Executing it early, after loading a model, lets the
// backend compile shaders before the first frame needs them.
VRM_API void vrm_world_flush(vrm_world* world);

// The command stream built by the last vrm_world_frame or vrm_world_flush call. The pointer and
// everything the stream points at stay valid until the next call into the world.
VRM_API const uint32_t* vrm_world_commands(const vrm_world* world);
VRM_API uint32_t vrm_world_command_words(const vrm_world* world);

#ifdef __cplusplus
}
#endif
