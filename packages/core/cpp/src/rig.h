// Rig features that act on an avatar's node transforms between the humanoid
// pose and the spring bones: node constraints (VRMC_node_constraint 1.0),
// look-at (VRMC_vrm lookAt) and animation clips (VRMC_vrm_animation).
//
// Each reproduces the three-vrm / three-vrm-animation behaviour it replaces,
// so the same inputs give the same pose.
#pragma once

#include <cstdint>
#include <vector>

#include "linalg.h"
#include "vrmjs/core.h"

namespace vrmjs {

// The node hierarchy the rig acts on (owned by the avatar).
struct RigNodes {
  const int32_t* parents;
  float* trs;               // 10 floats per node
  const math::Mat4* root;   // parent of root nodes (the avatar transform)
  uint32_t count;
};

// World matrix of `node` from the current local transforms, composed from
// the root down (world matrices cached on the avatar may be stale).
math::Mat4 worldOf(const RigNodes& nodes, int32_t node);

// ---------------------------------------------------------------------------
// Node constraints

class ConstraintSystem {
 public:
  // Rest state is the current local rotation of source and destination.
  // Returns a 1-based handle, or 0 on invalid input.
  uint32_t add(const vrm_constraint_desc& desc, const RigNodes& nodes);

  // Runs every constraint once, dependencies first (three-vrm's order).
  void update(const RigNodes& nodes);

  float* weights() { return weights_.empty() ? nullptr : weights_.data(); }
  uint32_t count() const { return static_cast<uint32_t>(constraints_.size()); }

 private:
  struct Constraint {
    uint32_t type;
    uint32_t source;
    uint32_t destination;
    math::Vec3 axis;
    math::Quat dstRest;
    math::Quat srcRest;
  };
  void sort(const RigNodes& nodes);

  std::vector<Constraint> constraints_;
  std::vector<float> weights_;
  std::vector<uint32_t> order_;
  bool sorted_ = false;
};

// ---------------------------------------------------------------------------
// Look-at

struct LookAt {
  uint32_t type;           // VRM_LOOK_AT_*
  math::Vec3 offset;       // from the head bone, in head space
  math::Vec3 faceFront;
  float rangeMaps[8];      // (inputMaxValue, outputScale) x inner, outer, down, up
  uint32_t expressions[4]; // lookUp, lookDown, lookLeft, lookRight (1-based, 0 = none)
  math::Quat restHeadWorld;
  float state[VRM_LOOK_AT_FLOATS];
  bool enabled = true;
};

// Yaw and pitch (degrees) to look at `target` (world space) from the head.
void lookAtYawPitch(const LookAt& lookAt, const math::Mat4& headWorld, const float* target, float& yaw, float& pitch);

// Normalized eye rotation for a yaw and pitch (degrees); `left` picks the
// eye, which decides whether a yaw is inward or outward.
math::Quat lookAtEyeRotation(const LookAt& lookAt, float yaw, float pitch, bool left);

// Expression weights (lookUp, lookDown, lookLeft, lookRight).
void lookAtExpressionWeights(const LookAt& lookAt, float yaw, float pitch, float out[4]);

// ---------------------------------------------------------------------------
// Animation clips

struct Track {
  uint32_t channel;        // VRM_CHANNEL_* + index
  uint32_t interpolation;  // VRM_INTERPOLATION_*
  uint32_t width;          // 4 rotation, 3 translation, 1 weight
  std::vector<float> times;
  std::vector<float> values;  // width per key (x3 for cubic splines: in-tangent, value, out-tangent)
};

struct Clip {
  bool alive = false;
  float duration = 0;
  float restHipsY = 0;
  uint32_t expressionCount = 0;
  std::vector<Track> tracks;
};

// Builds a clip from its description; returns false on invalid input.
bool buildClip(const vrm_clip_desc& desc, Clip& clip);

// Samples a track at `time` into `out` (track.width floats), as three.js
// interpolants do: clamped at both ends, quaternions slerped / normalized.
void sampleTrack(const Track& track, float time, float* out);

}  // namespace vrmjs
