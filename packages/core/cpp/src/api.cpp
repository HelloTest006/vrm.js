#include "vrmjs/core.h"

#include <cmath>
#include <cstdlib>
#include <new>

#include "generated/protocol.h"
#include "world.h"

struct vrm_world {
  vrmjs::World impl;
  explicit vrm_world(uint32_t flags) : impl(flags) {}
};

extern "C" {

uint32_t vrm_protocol_version(void) { return vrmjs::protocol::kVersion; }

void* vrm_alloc(uint32_t size) { return std::malloc(size); }

void vrm_free(void* ptr) { std::free(ptr); }

vrm_world* vrm_world_create(void) { return vrm_world_create_with(0); }

vrm_world* vrm_world_create_with(uint32_t flags) {
  void* memory = std::malloc(sizeof(vrm_world));
  if (!memory) return nullptr;
  return new (memory) vrm_world(flags);
}

void vrm_world_destroy(vrm_world* world) {
  if (!world) return;
  world->~vrm_world();
  std::free(world);
}

void vrm_world_set_camera(vrm_world* world, const float* params9) {
  if (params9) world->impl.setCamera(params9);
}

void vrm_world_set_clear_color(vrm_world* world, float r, float g, float b, float a) {
  world->impl.setClearColor(r, g, b, a);
}

uint32_t vrm_world_add_texture(vrm_world* world, uint32_t imageSlot, const void* data, uint32_t width,
                               uint32_t height, uint32_t format, uint32_t flags) {
  return world->impl.addTexture(imageSlot, data, width, height, format, flags);
}

uint32_t vrm_world_add_sampler(vrm_world* world, uint32_t magFilter, uint32_t minFilter, uint32_t mipmapFilter,
                               uint32_t addressU, uint32_t addressV) {
  return world->impl.addSampler(magFilter, minFilter, mipmapFilter, addressU, addressV);
}

uint32_t vrm_world_add_material(vrm_world* world, const vrm_material_desc* desc) {
  return desc ? world->impl.addMaterial(*desc) : 0;
}

void vrm_world_remove_texture(vrm_world* world, uint32_t texture) { world->impl.removeTexture(texture); }

void vrm_world_remove_sampler(vrm_world* world, uint32_t sampler) { world->impl.removeSampler(sampler); }

void vrm_world_remove_material(vrm_world* world, uint32_t material) { world->impl.removeMaterial(material); }

uint32_t vrm_world_create_shader(vrm_world* world, const char* hooks, uint32_t length) {
  if (!hooks && length) return 0;
  return world->impl.createShader(hooks, length);
}

uint32_t vrm_world_set_material_shader(vrm_world* world, uint32_t material, uint32_t shader) {
  return world->impl.setMaterialShader(material, shader) ? 1 : 0;
}

void vrm_world_set_material_user(vrm_world* world, uint32_t material, const float* values) {
  if (values) world->impl.setMaterialUser(material, values);
}

void vrm_world_set_material_color(vrm_world* world, uint32_t material, uint32_t type, const float* rgba) {
  if (rgba) world->impl.setMaterialColor(material, type, rgba);
}

void vrm_world_set_light(vrm_world* world, const float* direction3, const float* color3) {
  if (direction3 && color3) world->impl.setLight(direction3, color3);
}

uint32_t vrm_world_set_lights(vrm_world* world, uint32_t count, const vrm_light_desc* lights) {
  return lights && world->impl.setLights(count, lights) ? 1 : 0;
}

void vrm_world_set_hemisphere(vrm_world* world, const float* sky3, const float* ground3) {
  if (sky3 && ground3) world->impl.setHemisphere(sky3, ground3);
}

uint32_t vrm_world_set_environment(vrm_world* world, const vrm_environment_desc* desc) {
  return desc && world->impl.setEnvironment(*desc) ? 1 : 0;
}

void vrm_world_set_environment_sh(vrm_world* world, const float* sh27) { world->impl.setEnvironmentSH(sh27); }

uint32_t vrm_world_set_post(vrm_world* world, const vrm_post_desc* desc) {
  return desc && world->impl.setPost(*desc) ? 1 : 0;
}

uint32_t vrm_world_set_backdrop(vrm_world* world, uint32_t texture, uint32_t fit) {
  return world->impl.setBackdrop(texture, fit) ? 1 : 0;
}

void vrm_world_set_exposure(vrm_world* world, float exposure) {
  if (std::isfinite(exposure) && exposure >= 0) world->impl.setExposure(exposure);
}

uint32_t vrm_avatar_attach(vrm_world* world, uint32_t avatar, uint32_t parent, uint32_t node, const float* matrix16) {
  return matrix16 && world->impl.attachAvatar(avatar, parent, node, matrix16) ? 1 : 0;
}

void vrm_avatar_detach(vrm_world* world, uint32_t avatar) { world->impl.detachAvatar(avatar); }

void vrm_world_set_spring_turbulence(vrm_world* world, float strength, float frequency, float scale) {
  if (std::isfinite(strength) && std::isfinite(frequency) && std::isfinite(scale)) {
    world->impl.setSpringTurbulence(strength, frequency, scale);
  }
}

void vrm_avatar_set_spring_flags(vrm_world* world, uint32_t avatar, uint32_t flags) {
  world->impl.setSpringFlags(avatar, flags);
}

void vrm_world_set_ambient(vrm_world* world, const float* color3) {
  if (color3) world->impl.setAmbient(color3);
}

uint32_t vrm_world_set_shadow(vrm_world* world, const vrm_shadow_desc* desc) {
  return desc && world->impl.setShadow(*desc) ? 1 : 0;
}

const float* vrm_world_shadow_matrix(vrm_world* world) { return world->impl.shadowMatrix(); }

void vrm_avatar_set_static(vrm_world* world, uint32_t avatar, uint32_t is_static) {
  world->impl.setAvatarStatic(avatar, is_static != 0);
}

void vrm_avatar_invalidate(vrm_world* world, uint32_t avatar) { world->impl.invalidateAvatar(avatar); }

void vrm_avatar_set_visible(vrm_world* world, uint32_t avatar, uint32_t visible) {
  world->impl.setAvatarVisible(avatar, visible != 0);
}

uint32_t vrm_world_skinned_chunks(vrm_world* world) { return world->impl.lastSkinnedChunks(); }
uint32_t vrm_world_culled_avatars(vrm_world* world) { return world->impl.lastCulledAvatars(); }
uint32_t vrm_world_culled_cells(vrm_world* world) { return world->impl.lastCulledCells(); }
uint32_t vrm_world_draw_calls(vrm_world* world) { return world->impl.lastDrawCallCount(); }

void vrm_world_set_fog(vrm_world* world, uint32_t mode, const float* color3, float near, float far, float density) {
  if (color3) world->impl.setFog(mode, color3, near, far, density);
}

void vrm_world_set_tone_mapping(vrm_world* world, uint32_t mode) { world->impl.setToneMapping(mode); }

void vrm_avatar_set_shadow(vrm_world* world, uint32_t avatar, uint32_t cast, uint32_t receive) {
  world->impl.setAvatarShadow(avatar, cast != 0, receive != 0);
}

uint32_t vrm_avatar_create(vrm_world* world, uint32_t nodeCount, const int32_t* parents, const float* trs) {
  return world->impl.createAvatar(nodeCount, parents, trs);
}

void vrm_avatar_destroy(vrm_world* world, uint32_t avatar) { world->impl.destroyAvatar(avatar); }

float* vrm_avatar_node_trs(vrm_world* world, uint32_t avatar) { return world->impl.nodeTrs(avatar); }

void vrm_avatar_set_transform(vrm_world* world, uint32_t avatar, const float* matrix16) {
  world->impl.setAvatarTransform(avatar, matrix16);
}

uint32_t vrm_avatar_add_skin(vrm_world* world, uint32_t avatar, uint32_t jointCount, const uint32_t* jointNodes,
                             const float* inverseBind) {
  return world->impl.addSkin(avatar, jointCount, jointNodes, inverseBind);
}

uint32_t vrm_avatar_add_primitive(vrm_world* world, uint32_t avatar, const vrm_primitive_desc* desc) {
  return desc ? world->impl.addPrimitive(avatar, *desc) : 0;
}

void vrm_avatar_set_morph_weight(vrm_world* world, uint32_t avatar, uint32_t node, uint32_t index, float weight) {
  world->impl.setMorphWeight(avatar, node, index, weight);
}

uint32_t vrm_avatar_set_humanoid(vrm_world* world, uint32_t avatar, const int32_t* boneNodes) {
  return world->impl.setHumanoid(avatar, boneNodes) ? 1 : 0;
}

float* vrm_avatar_pose(vrm_world* world, uint32_t avatar) { return world->impl.pose(avatar); }

void vrm_avatar_set_humanoid_enabled(vrm_world* world, uint32_t avatar, uint32_t enabled) {
  world->impl.setHumanoidEnabled(avatar, enabled != 0);
}

uint32_t vrm_avatar_add_expression(vrm_world* world, uint32_t avatar, const vrm_expression_desc* desc) {
  return desc ? world->impl.addExpression(avatar, *desc) : 0;
}

float* vrm_avatar_expression_weights(vrm_world* world, uint32_t avatar) {
  return world->impl.expressionWeights(avatar);
}

float* vrm_avatar_motion_overlay(vrm_world* world, uint32_t avatar) {
  return world->impl.motionOverlay(avatar);
}

float* vrm_avatar_node_motion(vrm_world* world, uint32_t avatar, uint32_t count) {
  return world->impl.nodeMotion(avatar, count);
}

const float* vrm_avatar_node_worlds(vrm_world* world, uint32_t avatar) {
  return world->impl.nodeWorlds(avatar);
}

uint32_t vrm_avatar_bounds(vrm_world* world, uint32_t avatar, float* out6) {
  return out6 && world->impl.bounds(avatar, out6) ? 1 : 0;
}

float* vrm_avatar_ik(vrm_world* world, uint32_t avatar) {
  return world->impl.ik(avatar);
}

const float* vrm_avatar_final_pose(vrm_world* world, uint32_t avatar) {
  return world->impl.finalPose(avatar);
}

const float* vrm_avatar_final_expressions(vrm_world* world, uint32_t avatar) {
  return world->impl.finalExpressions(avatar);
}

uint32_t vrm_avatar_add_spring_collider(vrm_world* world, uint32_t avatar, const vrm_spring_collider_desc* desc) {
  return desc ? world->impl.addSpringCollider(avatar, *desc) : 0;
}

uint32_t vrm_avatar_add_spring(vrm_world* world, uint32_t avatar, const vrm_spring_desc* desc) {
  return desc ? world->impl.addSpring(avatar, *desc) : 0;
}

float* vrm_avatar_spring_params(vrm_world* world, uint32_t avatar) { return world->impl.springParams(avatar); }

void vrm_avatar_reset_springs(vrm_world* world, uint32_t avatar) { world->impl.resetSprings(avatar); }

uint32_t vrm_avatar_link_springs(vrm_world* world, uint32_t avatar, uint32_t springA, uint32_t springB, float stiffness) {
  return world->impl.linkSprings(avatar, springA, springB, stiffness) ? 1 : 0;
}

void vrm_avatar_clear_spring_links(vrm_world* world, uint32_t avatar) { world->impl.clearSpringLinks(avatar); }

void vrm_avatar_set_springs_enabled(vrm_world* world, uint32_t avatar, uint32_t enabled) {
  world->impl.setSpringsEnabled(avatar, enabled != 0);
}

void vrm_world_set_spring_wind(vrm_world* world, float x, float y, float z) {
  if (std::isfinite(x) && std::isfinite(y) && std::isfinite(z)) world->impl.setSpringWind(x, y, z);
}

void vrm_world_set_spring_force(vrm_world* world, float x, float y, float z) {
  if (std::isfinite(x) && std::isfinite(y) && std::isfinite(z)) world->impl.setSpringForce(x, y, z);
}

void vrm_world_set_spring_max_step(vrm_world* world, float maxStep) { world->impl.setSpringMaxStep(maxStep); }

void vrm_world_set_merging(vrm_world* world, uint32_t enabled) { world->impl.setMerging(enabled != 0); }

void vrm_world_set_profiling(vrm_world* world, uint32_t enabled) { world->impl.setProfiling(enabled != 0); }

uint32_t vrm_world_set_spring_lod(vrm_world* world, const vrm_spring_lod_desc* desc) {
  return desc && world->impl.setSpringLod(*desc) ? 1 : 0;
}

void vrm_avatar_set_spring_lod(vrm_world* world, uint32_t avatar, int32_t level) {
  world->impl.setAvatarSpringLod(avatar, level);
}

uint32_t vrm_avatar_spring_lod(vrm_world* world, uint32_t avatar) { return world->impl.avatarSpringLod(avatar); }

void vrm_avatar_set_view(vrm_world* world, uint32_t avatar, uint32_t view) { world->impl.setView(avatar, view); }

uint32_t vrm_avatar_add_constraint(vrm_world* world, uint32_t avatar, const vrm_constraint_desc* desc) {
  return desc ? world->impl.addConstraint(avatar, *desc) : 0;
}

float* vrm_avatar_constraint_weights(vrm_world* world, uint32_t avatar) {
  return world->impl.constraintWeights(avatar);
}

void vrm_avatar_set_constraints_enabled(vrm_world* world, uint32_t avatar, uint32_t enabled) {
  world->impl.setConstraintsEnabled(avatar, enabled != 0);
}

uint32_t vrm_avatar_set_look_at(vrm_world* world, uint32_t avatar, const vrm_look_at_desc* desc) {
  return desc && world->impl.setLookAt(avatar, *desc) ? 1 : 0;
}

float* vrm_avatar_look_at(vrm_world* world, uint32_t avatar) { return world->impl.lookAtState(avatar); }

void vrm_avatar_set_look_at_enabled(vrm_world* world, uint32_t avatar, uint32_t enabled) {
  world->impl.setLookAtEnabled(avatar, enabled != 0);
}

uint32_t vrm_world_add_clip(vrm_world* world, const vrm_clip_desc* desc) { return desc ? world->impl.addClip(*desc) : 0; }

void vrm_world_remove_clip(vrm_world* world, uint32_t clip) { world->impl.removeClip(clip); }

float vrm_world_clip_duration(vrm_world* world, uint32_t clip) { return world->impl.clipDuration(clip); }

uint32_t vrm_avatar_add_action(vrm_world* world, uint32_t avatar, uint32_t clip, const uint32_t* expressionMap,
                               uint32_t expressionMapCount) {
  return world->impl.addAction(avatar, clip, expressionMap, expressionMapCount);
}

void vrm_avatar_remove_action(vrm_world* world, uint32_t avatar, uint32_t action) {
  world->impl.removeAction(avatar, action);
}

float* vrm_avatar_actions(vrm_world* world, uint32_t avatar) { return world->impl.actions(avatar); }

void vrm_world_frame(vrm_world* world, float dt, uint32_t width, uint32_t height) {
  world->impl.frame(dt, width, height);
}

const uint32_t* vrm_world_commands(const vrm_world* world) { return world->impl.commands().data(); }

void vrm_world_flush(vrm_world* world) { world->impl.flush(); }

uint32_t vrm_world_command_words(const vrm_world* world) { return world->impl.commands().size(); }

}  // extern "C"
