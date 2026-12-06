#include "springs.h"

#include <algorithm>
#include <cmath>

#include "vrmjs/core.h"

namespace vrmjs {

namespace {

using math::Mat4;
using math::Quat;

using V3 = math::Vec3;
using math::dot;
using math::fromUnitVectors;
using math::length;
using math::normalize;
using math::position;
using math::transformPoint;
inline V3 load(const float* p) { return math::load3(p); }
inline void store(V3 v, float* p) { math::store3(v, p); }

inline V3 transformVector(const Mat4& m, V3 v) {
  const float* e = m.m;
  return {e[0] * v.x + e[4] * v.y + e[8] * v.z, e[1] * v.x + e[5] * v.y + e[9] * v.z,
          e[2] * v.x + e[6] * v.y + e[10] * v.z};
}

// Collision of a sphere of `radius` at `p` with a collider. Returns the signed
// distance; when negative, `dir` is the unit direction to push along.
float collide(const SpringCollider& c, const Mat4& m, V3 p, float radius, V3& dir) {
  if (c.shape == VRM_COLLIDER_PLANE) {
    // Normal through the normal matrix (inverse transpose of the 3x3).
    const Mat4 inv = math::inverseAffine(m);
    const float* e = inv.m;
    const V3 n0 = load(c.tail);
    const V3 n = normalize(V3{e[0] * n0.x + e[1] * n0.y + e[2] * n0.z, e[4] * n0.x + e[5] * n0.y + e[6] * n0.z,
                            e[8] * n0.x + e[9] * n0.y + e[10] * n0.z});
    dir = n;
    return dot(p - position(m), n) - radius;
  }
  const V3 head = position(m);
  V3 t = p - head;
  if (c.shape == VRM_COLLIDER_CAPSULE) {
    const V3 axis = transformPoint(m, load(c.tail) - load(c.offset)) - head;
    const float lengthSq = dot(axis, axis);
    const float d = dot(axis, t);
    if (d <= 0) {
      // closest to the head
    } else if (lengthSq <= d) {
      t = t - axis;
    } else {
      t = t - axis * (d / lengthSq);
    }
  }
  const float len = length(t);
  const float distance = c.inside ? c.radius - radius - len : len - radius - c.radius;
  if (distance < 0) {
    dir = t * (1.0f / len);
    if (c.inside) dir = dir * -1.0f;
  }
  return distance;
}

}  // namespace

uint32_t SpringSystem::addCollider(const SpringCollider& collider) {
  if (collider.node >= nodeCount_ || collider.shape > VRM_COLLIDER_PLANE) return 0;
  for (float v : {collider.offset[0], collider.offset[1], collider.offset[2], collider.radius, collider.tail[0],
                  collider.tail[1], collider.tail[2]}) {
    if (!std::isfinite(v)) return 0;
  }
  colliders_.push_back(collider);
  return static_cast<uint32_t>(colliders_.size());
}

uint32_t SpringSystem::addSpring(uint32_t jointCount, const uint32_t* jointNodes, const SpringParams* params,
                                 uint32_t colliderCount, const uint32_t* colliders, int32_t center,
                                 const int32_t* parents, const float* restTrs, float tailLength) {
  const bool virtualTail = tailLength > 0 && std::isfinite(tailLength);
  if (jointCount < (virtualTail ? 1u : 2u) || !jointNodes || !params) return 0;
  if (colliderCount && !colliders) return 0;
  if (center >= static_cast<int32_t>(nodeCount_) || center < -1) return 0;
  for (uint32_t i = 0; i < jointCount; ++i) {
    if (jointNodes[i] >= nodeCount_) return 0;
    const SpringParams& p = params[i];
    for (float v : {p.hitRadius, p.stiffness, p.gravityPower, p.dragForce, p.gravityDir[0], p.gravityDir[1],
                    p.gravityDir[2]}) {
      if (!std::isfinite(v)) return 0;
    }
  }
  for (uint32_t i = 0; i < colliderCount; ++i) {
    if (colliders[i] == 0 || colliders[i] > colliders_.size()) return 0;
  }

  const uint32_t colliderStart = static_cast<uint32_t>(colliderRefs_.size());
  for (uint32_t i = 0; i < colliderCount; ++i) colliderRefs_.push_back(colliders[i] - 1);

  const uint32_t simulated = virtualTail ? jointCount : jointCount - 1;
  for (uint32_t i = 0; i < simulated; ++i) {
    Joint j{};
    j.node = jointNodes[i];
    j.virtualTail = i + 1 == jointCount;
    j.child = j.virtualTail ? j.node : jointNodes[i + 1];
    j.center = center;
    j.colliderStart = colliderStart;
    j.colliderCount = colliderCount;
    const float* t = restTrs + size_t(j.node) * 10;
    j.initialLocal = math::compose(t, t + 3, t + 7);
    j.initialLocalRotation = {t[3], t[4], t[5], t[6]};
    if (j.virtualTail) {
      // three-vrm: bone.position.normalize() * 0.07 (zero stays zero).
      const V3 dir = normalize(load(t));
      store(dir * tailLength, j.childLocal);
    } else {
      // The tail's rest position in the joint's space: the child's local
      // translation (three-vrm uses child.position, assuming a direct child).
      const float* c = restTrs + size_t(j.child) * 10;
      j.childLocal[0] = c[0], j.childLocal[1] = c[1], j.childLocal[2] = c[2];
    }
    const V3 axis = normalize(load(j.childLocal));
    store(axis, j.boneAxis);
    j.active = length(axis) > 0;
    for (uint32_t d = j.node; parents[d] >= 0; d = static_cast<uint32_t>(parents[d])) ++j.depth;
    joints_.push_back(j);
    SpringParams p = params[i];
    p.pad = 0;
    params_.push_back(p);
  }
  prepared_ = false;
  needsReset_ = true;
  return ++springCount_;
}

void SpringSystem::prepare(const SpringNodes& nodes) {
  sorted_.resize(joints_.size());
  for (uint32_t i = 0; i < sorted_.size(); ++i) sorted_[i] = i;
  std::stable_sort(sorted_.begin(), sorted_.end(),
                   [this](uint32_t a, uint32_t b) { return joints_[a].depth < joints_[b].depth; });

  std::vector<uint8_t> isJoint(nodes.count, 0), below(nodes.count, 0);
  for (const Joint& j : joints_) {
    if (j.active) isJoint[j.node] = 1;
  }
  downstream_.clear();
  for (uint32_t i = 0; i < nodes.count; ++i) {
    const uint32_t n = nodes.order[i];
    const int32_t p = nodes.parents[n];
    below[n] = p >= 0 && (isJoint[p] || below[p]);
    if (below[n] && !isJoint[n]) downstream_.push_back(n);
  }

  // Nodes between a joint and the nearest joint above it are moved by that
  // joint, so they are refreshed before the joint reads its parent.
  chains_.clear();
  for (Joint& j : joints_) {
    j.chainStart = static_cast<uint32_t>(chains_.size());
    for (int32_t p = nodes.parents[j.node]; p >= 0 && !isJoint[p] && below[p]; p = nodes.parents[p]) {
      chains_.push_back(static_cast<uint32_t>(p));
    }
    j.chainCount = static_cast<uint32_t>(chains_.size()) - j.chainStart;
    std::reverse(chains_.begin() + j.chainStart, chains_.end());
    // A joint whose parent no joint moves still has the world matrix the
    // frame's transform update gave it; others go stale as joints above turn.
    const int32_t parent = nodes.parents[j.node];
    j.stale = j.chainCount > 0 || (parent >= 0 && isJoint[parent]);
  }
  colliderMatrices_.resize(colliders_.size());
  prepared_ = true;
}

void SpringSystem::refreshWorld(uint32_t node, const SpringNodes& nodes) {
  const int32_t parent = nodes.parents[node];
  const float* t = nodes.trs + size_t(node) * 10;
  const Mat4 local = math::compose(t, t + 3, t + 7);
  math::mulAffine((parent < 0 ? *nodes.root : nodes.world[parent]).m, local.m, nodes.world[node].m);
}

void SpringSystem::refreshChain(const Joint& joint, const SpringNodes& nodes) {
  for (uint32_t i = 0; i < joint.chainCount; ++i) refreshWorld(chains_[joint.chainStart + i], nodes);
}

void SpringSystem::resetJoint(Joint& j, const SpringNodes& nodes) {
  refreshChain(j, nodes);
  float* q = nodes.trs + size_t(j.node) * 10 + 3;
  q[0] = j.initialLocalRotation.x, q[1] = j.initialLocalRotation.y;
  q[2] = j.initialLocalRotation.z, q[3] = j.initialLocalRotation.w;
  refreshWorld(j.node, nodes);
  V3 tail = transformPoint(nodes.world[j.node], load(j.childLocal));
  if (j.center >= 0) tail = transformPoint(math::inverseAffine(nodes.world[j.center]), tail);
  store(tail, j.currentTail);
  store(tail, j.prevTail);
}


void SpringSystem::stepJoint(Joint& j, const SpringParams& s, float dt, const float force[3],
                             const SpringNodes& nodes, float frames) {
  refreshChain(j, nodes);
  const int32_t parent = nodes.parents[j.node];
  const Mat4& parentWorld = parent < 0 ? *nodes.root : nodes.world[parent];
  if (j.stale) refreshWorld(j.node, nodes);
  const Mat4& world = nodes.world[j.node];

  const V3 worldPosition = position(world);
  // As in three-vrm, the length is measured to where the child was at the
  // end of the previous update, not to where it is now. When the avatar
  // moves, the bone stretches a little; reproducing that keeps the motion
  // identical to three-vrm's.
  // A virtual tail has no node: three-vrm measures it through the joint's
  // current world matrix instead.
  const V3 childWorld = j.virtualTail ? transformPoint(world, load(j.childLocal)) : load(j.lastChildWorld);
  const float boneLength = length(childWorld - worldPosition);
  Mat4 initialWorld;
  math::mulAffine(parentWorld.m, j.initialLocal.m, initialWorld.m);
  const V3 worldAxis = normalize(transformVector(initialWorld, load(j.boneAxis)));

  // Verlet step in center space, then forces in world space.
  const V3 current = load(j.currentTail);
  // three-vrm's step is per frame: inertia carries the last step's
  // displacement, forces add (force x dt) to it. A step covering `frames`
  // frames (level of detail) carries `frames` frames of displacement, so
  // drag applies `frames` times and forces scale by `frames` once more, to
  // give the same velocity change per second. frames == 1 is three-vrm.
  const float keep = 1.0f - s.dragForce;
  const bool exact = frames == 1.0f;
  const V3 inertia = (current - load(j.prevTail)) * (exact ? keep : std::pow(std::max(keep, 0.0f), frames));
  V3 next = current + inertia;
  if (j.center >= 0) next = transformPoint(nodes.world[j.center], next);
  const float t = exact ? dt : dt * frames;
  next = next + worldAxis * (s.stiffness * t) + load(s.gravityDir) * (s.gravityPower * t) + load(force) * t;

  // Keep the bone length.
  next = worldPosition + normalize(next - worldPosition) * boneLength;

  for (uint32_t i = 0; i < j.colliderCount; ++i) {
    const uint32_t c = colliderRefs_[j.colliderStart + i];
    V3 dir{};
    const float distance = collide(colliders_[c], colliderMatrices_[c], next, s.hitRadius, dir);
    if (distance < 0) {
      next = next + dir * -distance;
      next = worldPosition + normalize(next - worldPosition) * boneLength;
    }
  }

  store(current, j.prevTail);
  store(j.center >= 0 ? transformPoint(math::inverseAffine(nodes.world[j.center]), next) : next, j.currentTail);

  // Rotate the bone from its rest axis to the new tail direction.
  const V3 local = normalize(transformPoint(math::inverseAffine(initialWorld), next));
  const Quat q = math::mul(j.initialLocalRotation, fromUnitVectors(load(j.boneAxis), local));
  float* r = nodes.trs + size_t(j.node) * 10 + 3;
  r[0] = q.x, r[1] = q.y, r[2] = q.z, r[3] = q.w;
  refreshWorld(j.node, nodes);
}

void SpringSystem::update(float dt, const float force[3], float maxStep, const SpringNodes& nodes, uint32_t frames) {
  if (joints_.empty()) return;
  const bool reset = needsReset_;
  if (!reset && !(dt > 0)) return;
  if (!prepared_) prepare(nodes);

  // Collider shapes follow their nodes; the offset is applied in node space.
  for (size_t c = 0; c < colliders_.size(); ++c) {
    const SpringCollider& collider = colliders_[c];
    Mat4& m = colliderMatrices_[c];
    m = nodes.world[collider.node];
    const V3 p = transformPoint(m, load(collider.offset));
    m.m[12] = p.x, m.m[13] = p.y, m.m[14] = p.z;
  }

  if (reset) {
    for (uint32_t index : sorted_) {
      if (joints_[index].active) resetJoint(joints_[index], nodes);
    }
    for (Joint& j : joints_) {
      if (!j.virtualTail) store(position(nodes.world[j.child]), j.lastChildWorld);
    }
    needsReset_ = false;
  }
  if (dt > 0) {
    const uint32_t steps =
        maxStep > 0 ? std::max(1u, static_cast<uint32_t>(std::ceil(dt / maxStep - 1e-4f))) : 1u;
    const float step = dt / static_cast<float>(steps);
    const float stepFrames = std::max(1.0f, static_cast<float>(frames) / static_cast<float>(steps));
    for (uint32_t s = 0; s < steps; ++s) {
      for (uint32_t index : sorted_) {
        Joint& j = joints_[index];
        if (j.active) stepJoint(j, params_[index], step, force, nodes, stepFrames);
      }
    }
  }
  for (uint32_t node : downstream_) refreshWorld(node, nodes);
  for (Joint& j : joints_) {
    if (!j.virtualTail) store(position(nodes.world[j.child]), j.lastChildWorld);
  }
}

}  // namespace vrmjs
