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

// Closest points of segments p0-p1 and q0-q1 (Ericson, Real-Time Collision
// Detection 5.1.9). `s` is the parameter along p.
void closestPoints(V3 p0, V3 p1, V3 q0, V3 q1, float& s, V3& onP, V3& onQ) {
  const V3 d1 = p1 - p0, d2 = q1 - q0, r = p0 - q0;
  const float a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  float t = 0;
  s = 0;
  if (a > 1e-12f && e > 1e-12f) {
    const float b = dot(d1, d2), c = dot(d1, r);
    const float denom = a * e - b * b;
    if (denom > 1e-12f) s = std::clamp((b * f - c * e) / denom, 0.0f, 1.0f);
    t = (b * s + f) / e;
    if (t < 0) t = 0, s = std::clamp(-c / a, 0.0f, 1.0f);
    else if (t > 1) t = 1, s = std::clamp((b - c) / a, 0.0f, 1.0f);
  } else if (a > 1e-12f) {
    s = std::clamp(-dot(d1, r) / a, 0.0f, 1.0f);
  } else if (e > 1e-12f) {
    t = std::clamp(f / e, 0.0f, 1.0f);
  }
  onP = p0 + d1 * s;
  onQ = q0 + d2 * t;
}

// The wind `f` at `p`. Without turbulence it is `f` itself; with it, sums
// of travelling sine waves make gusts along the wind and a sideways sway.
V3 windAt(const SpringWind& w, V3 f, V3 p) {
  const float strength = length(f);
  if (!(w.turbulence > 0) || !(strength > 0)) return f;
  const float t = w.time * w.frequency * 6.2831853f;
  const V3 q = p * w.scale;
  const float gust = 0.5f * std::sin(q.x + 1.7f * q.z + t) + 0.3f * std::sin(2.3f * q.y - 0.9f * q.x + 1.618f * t + 1.3f) +
                     0.2f * std::sin(3.1f * q.z + 1.3f * q.y + 2.71f * t + 4.1f);
  const float sway = std::sin(1.9f * q.x - 1.1f * q.z + 0.83f * t + 2.0f);
  V3 side = math::cross(f, V3{0, 1, 0});
  const float sideLength = length(side);
  side = sideLength > 1e-6f * strength ? side * (strength / sideLength) : V3{strength, 0, 0};
  return f * (1.0f + w.turbulence * gust) + side * (0.5f * w.turbulence * sway);
}

// three-vrm's step is tuned per frame at this rate; time correction keeps
// its motion at every other rate.
constexpr float kReferenceStep = 1.0f / 60.0f;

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
    j.windShare = 1.0f / static_cast<float>(simulated);
    for (uint32_t d = j.node; parents[d] >= 0; d = static_cast<uint32_t>(parents[d])) ++j.depth;
    joints_.push_back(j);
    SpringParams p = params[i];
    p.maxAngle = 0;
    params_.push_back(p);
  }
  if (springStarts_.empty()) springStarts_.push_back(0);
  springStarts_.push_back(static_cast<uint32_t>(joints_.size()));
  prepared_ = false;
  needsReset_ = true;
  return ++springCount_;
}

bool SpringSystem::linkSprings(uint32_t a, uint32_t b, float stiffness) {
  if (a == 0 || b == 0 || a == b || a > springCount_ || b > springCount_) return false;
  if (!std::isfinite(stiffness) || stiffness <= 0) return false;
  const uint32_t startA = springStarts_[a - 1], countA = springStarts_[a] - startA;
  const uint32_t startB = springStarts_[b - 1], countB = springStarts_[b] - startB;
  jointLinks_.resize(joints_.size());
  for (uint32_t i = 0; i < std::min(countA, countB); ++i) {
    const uint32_t index = static_cast<uint32_t>(links_.size());
    links_.push_back({startA + i, startB + i, -1.0f, std::min(stiffness, 1.0f)});
    jointLinks_[startA + i].push_back(index);
    jointLinks_[startB + i].push_back(index);
  }
  return true;
}

void SpringSystem::clearLinks() {
  links_.clear();
  jointLinks_.clear();
}

// Where a joint's tail is drawn: along the simulated tail's direction, at the
// bone's own length. (The simulated tail itself is kept at the length
// measured to where the child was a frame ago, as three-vrm has it, which
// is off by a frame's travel while the avatar moves.)
V3 SpringSystem::worldTail(const Joint& joint, const SpringNodes& nodes) const {
  V3 tail = load(joint.currentTail);
  if (joint.center >= 0) tail = transformPoint(nodes.world[joint.center], tail);
  const Mat4& world = nodes.world[joint.node];
  const V3 from = position(world);
  return from + normalize(tail - from) * length(transformVector(world, load(joint.childLocal)));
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


void SpringSystem::stepJoint(Joint& j, const SpringParams& s, float dt, const SpringWind& wind,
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
  V3 inertia;
  float t;
  if (flags_ & VRM_SPRING_TIME_CORRECTED) {
    // The same motion at any step length: the displacement carried over is
    // rescaled from the previous step's length to this one's (time-corrected
    // Verlet), drag is applied per reference frame of time, and forces,
    // being accelerations, grow with the step squared. A step of exactly
    // the reference length is three-vrm's.
    const float ratio = dt / kReferenceStep;
    const float carry = previousStep_ > 0 ? dt / previousStep_ : 1.0f;
    inertia = (current - load(j.prevTail)) * (carry * std::pow(std::max(keep, 0.0f), ratio));
    t = dt * ratio;
  } else {
    inertia = (current - load(j.prevTail)) * (exact ? keep : std::pow(std::max(keep, 0.0f), frames));
    t = exact ? dt : dt * frames;
  }
  V3 next = current + inertia;
  if (j.center >= 0) next = transformPoint(nodes.world[j.center], next);
  // Wind pushes each joint in proportion to the forces that hold it (its
  // stiffness and gravity), split over the chain: bones lean with the wind
  // instead of being torn away where the model's springs are soft or long.
  const float hold = std::max(s.stiffness + s.gravityPower, 0.02f) * j.windShare;
  const V3 push = windAt(wind, load(wind.force), worldPosition) + windAt(wind, load(wind.wind), worldPosition) * hold;
  next = next + worldAxis * (s.stiffness * t) + load(s.gravityDir) * (s.gravityPower * t) + push * t;

  const auto tie = [&]() {
  // Cloth links: the tail may not move further from the tails it is tied to
    // than at rest. The joint takes the whole stretch back against where the
    // other tail is now (the other does the same in its turn, against this
    // one's new place), in a few rounds, since a joint in the middle of a
    // sheet is tied to both sides and its bone has a length to keep.
    const size_t index = static_cast<size_t>(&j - joints_.data());
    if (index < jointLinks_.size() && !jointLinks_[index].empty()) {
      // On the tail as it is drawn (see worldTail).
      const float drawnLength = length(transformVector(world, load(j.childLocal)));
      next = worldPosition + normalize(next - worldPosition) * drawnLength;
      for (int round = 0; round < 3; ++round) {
        bool moved = false;
        for (uint32_t l : jointLinks_[index]) {
          const Link& link = links_[l];
          if (link.rest < 0) continue;
          const Joint& other = joints_[link.a == index ? link.b : link.a];
          if (!other.active) continue;
          const V3 apart = next - worldTail(other, nodes);
          const float distance = length(apart);
          if (distance > link.rest * 1.001f && distance > 1e-6f) {
            next = next - apart * ((distance - link.rest) / distance * link.stiffness);
            moved = true;
          }
        }
        if (!moved) break;
        next = worldPosition + normalize(next - worldPosition) * drawnLength;
      }
    }
  };
  tie();

  // Keep the bone length.
  next = worldPosition + normalize(next - worldPosition) * boneLength;

  // Angle limit: the bone stays inside a cone around its rest direction.
  if (s.maxAngle > 0 && s.maxAngle < 3.1415927f) {
    const V3 dir = normalize(next - worldPosition);
    const float c = dot(dir, worldAxis);
    const float limit = std::cos(s.maxAngle);
    if (c < limit) {
      V3 side = dir - worldAxis * c;
      const float sideLength = length(side);
      if (sideLength > 1e-6f) {
        side = side * (1.0f / sideLength);
      } else {
        // Pointing straight back: any side will do.
        side = normalize(math::cross(worldAxis, std::fabs(worldAxis.y) < 0.9f ? V3{0, 1, 0} : V3{1, 0, 0}));
      }
      next = worldPosition + (worldAxis * limit + side * std::sin(s.maxAngle)) * boneLength;
    }
  }

  for (uint32_t i = 0; i < j.colliderCount; ++i) {
    const uint32_t c = colliderRefs_[j.colliderStart + i];
    V3 dir{};
    const float distance = collide(colliders_[c], colliderMatrices_[c], next, s.hitRadius, dir);
    if (distance < 0) {
      next = next + dir * -distance;
      next = worldPosition + normalize(next - worldPosition) * boneLength;
    }
  }
  if (flags_ & VRM_SPRING_BONE_COLLISION) {
    // The bone as a capsule (joint to tail, the tail's radius) against
    // spheres and capsules: where it is too close, the tail swings out far
    // enough to clear the nearest point. Close to the joint the lever is
    // short, so the correction is capped (and finishes over a few frames).
    for (uint32_t i = 0; i < j.colliderCount; ++i) {
      const uint32_t ci = colliderRefs_[j.colliderStart + i];
      const SpringCollider& c = colliders_[ci];
      if (c.inside || c.shape == VRM_COLLIDER_PLANE) continue;
      const Mat4& m = colliderMatrices_[ci];
      const V3 head = position(m);
      const V3 end = c.shape == VRM_COLLIDER_CAPSULE ? transformPoint(m, load(c.tail) - load(c.offset)) : head;
      // A joint that itself sits inside the collider (a skirt hanging from
      // hips that the leg capsules reach into) has a bone that starts
      // inside it: no swing can clear that, and trying flings the bone out
      // sideways. Such bones collide with their tail only, as VRM specifies.
      {
        const V3 axis = end - head;
        const float lengthSq = dot(axis, axis);
        const float u = lengthSq > 1e-12f ? std::clamp(dot(worldPosition - head, axis) / lengthSq, 0.0f, 1.0f) : 0.0f;
        if (length(worldPosition - (head + axis * u)) < c.radius + s.hitRadius) continue;
      }
      float along;
      V3 onBone, onCollider;
      closestPoints(worldPosition, next, head, end, along, onBone, onCollider);
      if (along < 0.05f || along >= 1.0f) continue;  // at the joint (cannot move), or the tail (done above)
      const V3 away = onBone - onCollider;
      const float distance = length(away);
      const float depth = c.radius + s.hitRadius - distance;
      if (depth <= 0 || distance < 1e-6f) continue;
      next = next + away * (depth / (distance * std::max(along, 0.25f)));
      next = worldPosition + normalize(next - worldPosition) * boneLength;
    }
  }

  // Again after the colliders: what they push out takes its neighbours along.
  tie();
  next = worldPosition + normalize(next - worldPosition) * boneLength;

  store(current, j.prevTail);
  store(j.center >= 0 ? transformPoint(math::inverseAffine(nodes.world[j.center]), next) : next, j.currentTail);

  // Rotate the bone from its rest axis to the new tail direction.
  const V3 local = normalize(transformPoint(math::inverseAffine(initialWorld), next));
  const Quat q = math::mul(j.initialLocalRotation, fromUnitVectors(load(j.boneAxis), local));
  float* r = nodes.trs + size_t(j.node) * 10 + 3;
  r[0] = q.x, r[1] = q.y, r[2] = q.z, r[3] = q.w;
  refreshWorld(j.node, nodes);
}

void SpringSystem::update(float dt, const SpringWind& wind, float maxStep, const SpringNodes& nodes, uint32_t frames) {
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
    previousStep_ = 0;
  }
  // Links not measured yet take the distance their tails are at now: the
  // rest pose after a reset.
  for (Link& link : links_) {
    if (link.rest < 0) link.rest = length(worldTail(joints_[link.a], nodes) - worldTail(joints_[link.b], nodes));
  }
  if (dt > 0) {
    // Time-corrected springs never take a step longer than the reference
    // one: a 30 Hz frame is two 60 Hz steps, exactly what 60 Hz simulates.
    // (Not for level-of-detail steps, which cover several frames to save work.)
    if ((flags_ & VRM_SPRING_TIME_CORRECTED) && frames == 1 && !(maxStep > 0 && maxStep < kReferenceStep)) {
      maxStep = kReferenceStep;
    }
    const uint32_t steps =
        maxStep > 0 ? std::max(1u, static_cast<uint32_t>(std::ceil(dt / maxStep - 1e-4f))) : 1u;
    const float step = dt / static_cast<float>(steps);
    const float stepFrames = std::max(1.0f, static_cast<float>(frames) / static_cast<float>(steps));
    for (uint32_t s = 0; s < steps; ++s) {
      for (uint32_t index : sorted_) {
        Joint& j = joints_[index];
        if (j.active) stepJoint(j, params_[index], step, wind, nodes, stepFrames);
      }
      previousStep_ = step;
    }
  }
  for (uint32_t node : downstream_) refreshWorld(node, nodes);
  for (Joint& j : joints_) {
    if (!j.virtualTail) store(position(nodes.world[j.child]), j.lastChildWorld);
  }
}

}  // namespace vrmjs
