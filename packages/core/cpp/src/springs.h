// Spring bones (VRMC_springBone 1.0, plus the extended collider shapes).
//
// The per-joint update reproduces three-vrm's VRMSpringBoneJoint.update step
// for step, quirks included (see the bone length in springs.cpp), so the same
// inputs give the same motion. On top
// of that: lazy initialisation (the first simulated frame settles every joint
// against the current pose), explicit reset for teleports, zero-copy joint
// parameters for runtime tuning, an external force (wind) and optional
// sub-stepping.
//
// Opt-in physics beyond three-vrm (all off by default, so the default motion
// stays identical to three-vrm's):
// - VRM_SPRING_TIME_CORRECTED: the same motion at any frame rate (three-vrm's
//   drag and inertia are per frame, so its springs are stiffer at 30 Hz and
//   floppier at 144 Hz than at 60 Hz).
// - VRM_SPRING_BONE_COLLISION: the whole bone collides, not only its tail,
//   so hair and skirts do not sink into the body between joints.
// - A per-joint angle limit (SpringParams::maxAngle) from the rest direction.
// - Gusty wind: SpringWind's turbulence varies the force in space and time.
#pragma once

#include <cstdint>
#include <vector>

#include "linalg.h"

namespace vrmjs {

// Per-joint parameters, exposed to the host as a float array (8 per joint).
struct SpringParams {
  float hitRadius;
  float stiffness;
  float gravityPower;
  float dragForce;
  float gravityDir[3];
  float maxAngle;  // radians from the rest direction; 0: no limit
};
static_assert(sizeof(SpringParams) == 32);

struct SpringCollider {
  uint32_t node;
  uint32_t shape;     // VRM_COLLIDER_*
  float offset[3];
  float radius;
  float tail[3];      // capsule tail, or plane normal
  bool inside;
};

// The node hierarchy the springs act on (owned by the avatar).
struct SpringNodes {
  const int32_t* parents;
  float* trs;               // 10 floats per node; joint rotations are written here
  math::Mat4* world;        // world matrices, updated in place
  const math::Mat4* root;   // parent of root nodes (the avatar transform)
  const uint32_t* order;    // parents before children
  uint32_t count;
};

// The external force on every joint. With `turbulence` > 0 it varies around
// `force` in space and time (gusts), by up to that fraction of its strength.
struct SpringWind {
  float force[3] = {0, 0, 0};  // an acceleration on every joint, in the units of gravity
  // Wind, relative to what holds each bone in place: a wind of length 1
  // across a chain leans its tip about 45 degrees, however stiff the model's
  // author made it and however many joints the chain has.
  float wind[3] = {0, 0, 0};
  float turbulence = 0;
  float frequency = 1;  // gusts per second
  float scale = 1;      // gust cells per metre
  float time = 0;
};

class SpringSystem {
 public:
  explicit SpringSystem(uint32_t nodeCount) : nodeCount_(nodeCount) {}

  // Returns a 1-based collider handle, or 0 on invalid input.
  uint32_t addCollider(const SpringCollider& collider);

  // A chain of `jointCount` nodes; every node but the last is simulated, the
  // next node being its tail (as in VRMC_springBone 1.0). `params` holds one
  // entry per node (the last is unused). `colliders` are collider handles,
  // already expanded from collider groups. `center` is a node or -1.
  // `restTrs` is the rest pose. With `tailLength` > 0 the last node is
  // simulated as well, with a virtual tail that far along its own local
  // translation (three-vrm's rule for VRM 0.x leaf bones). Returns a
  // 1-based spring handle, or 0.
  uint32_t addSpring(uint32_t jointCount, const uint32_t* jointNodes, const SpringParams* params,
                     uint32_t colliderCount, const uint32_t* colliders, int32_t center, const int32_t* parents,
                     const float* restTrs, float tailLength = 0);

  // Settles every joint against the pose of the next simulated frame.
  void reset() { needsReset_ = true; }

  // Runs after node world matrices are up to date. Writes joint rotations
  // into `nodes.trs` and refreshes the world matrices of joints and of every
  // node below them.
  // `frames` > 1 when the step covers several skipped frames (level of
  // detail): drag and forces are scaled so motion per second stays close to
  // the per-frame simulation's.
  void update(float dt, const SpringWind& wind, float maxStep, const SpringNodes& nodes, uint32_t frames = 1);

  // Cloth: ties two springs (1-based handles) together side by side, joint
  // by joint down their length, so that the chains of a skirt or a coat
  // move as one sheet: the tails of the tied joints are kept from moving
  // further apart than they are at rest (they may still come together, as
  // cloth folds). `stiffness` 0-1: how much of the stretch each step takes
  // back. Returns false on invalid input.
  bool linkSprings(uint32_t a, uint32_t b, float stiffness);
  void clearLinks();
  uint32_t linkCount() const { return static_cast<uint32_t>(links_.size()); }

  // VRM_SPRING_* bits.
  void setFlags(uint32_t flags) { flags_ = flags; }
  uint32_t flags() const { return flags_; }

  SpringParams* params() { return params_.empty() ? nullptr : params_.data(); }
  uint32_t jointCount() const { return static_cast<uint32_t>(joints_.size()); }

  // For tests: current tail of a joint, in world space when it has no center.
  const float* tail(uint32_t joint) const { return joints_[joint].currentTail; }

 private:
  struct Joint {
    uint32_t node;
    uint32_t child;
    int32_t center;
    uint32_t colliderStart, colliderCount;  // into colliderRefs_
    uint32_t chainStart, chainCount;        // into chains_: stale ancestors to refresh first
    uint32_t depth;
    bool active;                            // false for degenerate (zero-length) bones
    bool stale;                             // a joint above moves it: refresh its world first
    bool virtualTail;                       // no child node: the tail is childLocal in its own space
    float windShare;                        // 1 / joints in the chain: each takes its share of the wind's lean
    math::Mat4 initialLocal;
    math::Quat initialLocalRotation;
    float childLocal[3];
    float boneAxis[3];
    float currentTail[3];
    float prevTail[3];
    float lastChildWorld[3];  // child position at the end of the previous update
  };

  void prepare(const SpringNodes& nodes);
  void resetJoint(Joint& joint, const SpringNodes& nodes);
  void stepJoint(Joint& joint, const SpringParams& params, float dt, const SpringWind& wind, const SpringNodes& nodes,
                 float frames);
  void refreshChain(const Joint& joint, const SpringNodes& nodes);
  void refreshWorld(uint32_t node, const SpringNodes& nodes);

  uint32_t nodeCount_;
  std::vector<SpringCollider> colliders_;
  std::vector<math::Mat4> colliderMatrices_;  // per frame
  std::vector<Joint> joints_;                 // in add order; params_ is parallel
  std::vector<SpringParams> params_;
  std::vector<uint32_t> colliderRefs_;
  std::vector<uint32_t> sorted_;              // joint indices, ancestors first
  std::vector<uint32_t> chains_;
  std::vector<uint32_t> downstream_;          // non-joint nodes below a joint, parents first
  // Cloth links between the tails of two joints.
  struct Link {
    uint32_t a, b;
    float rest;  // distance at rest; negative until measured
    float stiffness;
  };
  std::vector<Link> links_;
  std::vector<std::vector<uint32_t>> jointLinks_;  // per joint: its links (empty without any)
  std::vector<uint32_t> springStarts_;             // first joint of each spring, and the total at the end
  math::Vec3 worldTail(const Joint& joint, const SpringNodes& nodes) const;
  uint32_t springCount_ = 0;
  bool prepared_ = false;
  bool needsReset_ = true;
  uint32_t flags_ = 0;
  float previousStep_ = 0;  // seconds; 0 after a reset
};

}  // namespace vrmjs
