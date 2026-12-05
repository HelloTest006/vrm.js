#include "rig.h"

#include <algorithm>
#include <cmath>

namespace vrmjs {

using math::Mat4;
using math::Quat;
using math::Vec3;

namespace {

constexpr float kPi = 3.14159265358979f;
constexpr float kDeg = 180.0f / kPi;
constexpr float kRad = kPi / 180.0f;

Quat rotationAt(const float* trs, uint32_t node) {
  const float* q = trs + size_t(node) * 10 + 3;
  return {q[0], q[1], q[2], q[3]};
}

void setRotation(float* trs, uint32_t node, const Quat& q) {
  float* out = trs + size_t(node) * 10 + 3;
  out[0] = q.x, out[1] = q.y, out[2] = q.z, out[3] = q.w;
}

// three-vrm calcAzimuthAltitude.
void azimuthAltitude(Vec3 v, float& azimuth, float& altitude) {
  azimuth = std::atan2(-v.z, v.x);
  altitude = std::atan2(v.y, std::sqrt(v.x * v.x + v.z * v.z));
}

// Wraps to [-pi, pi] as three-vrm's sanitizeAngle does.
float sanitizeAngle(float angle) { return angle - 2.0f * kPi * std::round(angle / 2.0f / kPi); }

float rangeMap(const float* map, float value) {
  const float x = value / map[0];
  return map[1] * (x < 0 ? 0 : (x > 1 ? 1 : x));
}

}  // namespace

Mat4 worldOf(const RigNodes& nodes, int32_t node) {
  if (node < 0) return *nodes.root;
  int32_t chain[256];
  int depth = 0;
  for (int32_t n = node; n >= 0 && depth < 256; n = nodes.parents[n]) chain[depth++] = n;
  Mat4 world = *nodes.root;
  for (int i = depth - 1; i >= 0; --i) {
    const float* t = nodes.trs + size_t(chain[i]) * 10;
    world = math::mul(world, math::compose(t, t + 3, t + 7));
  }
  return world;
}

// ---------------------------------------------------------------------------
// Node constraints

uint32_t ConstraintSystem::add(const vrm_constraint_desc& desc, const RigNodes& nodes) {
  if (desc.type > VRM_CONSTRAINT_ROTATION || desc.source >= nodes.count || desc.destination >= nodes.count ||
      desc.source == desc.destination || !std::isfinite(desc.weight)) {
    return 0;
  }
  Constraint c{};
  c.type = desc.type;
  c.source = desc.source;
  c.destination = desc.destination;
  if (desc.type == VRM_CONSTRAINT_ROLL) {
    if (desc.axis > 2) return 0;
    c.axis = {desc.axis == 0 ? 1.0f : 0.0f, desc.axis == 1 ? 1.0f : 0.0f, desc.axis == 2 ? 1.0f : 0.0f};
  } else if (desc.type == VRM_CONSTRAINT_AIM) {
    if (desc.axis > 5) return 0;
    const float sign = desc.axis % 2 == 0 ? 1.0f : -1.0f;
    const uint32_t a = desc.axis / 2;
    c.axis = {a == 0 ? sign : 0.0f, a == 1 ? sign : 0.0f, a == 2 ? sign : 0.0f};
  }
  c.dstRest = rotationAt(nodes.trs, desc.destination);
  c.srcRest = rotationAt(nodes.trs, desc.source);
  constraints_.push_back(c);
  weights_.push_back(desc.weight);
  sorted_ = false;
  return static_cast<uint32_t>(constraints_.size());
}

// three-vrm's VRMNodeConstraintManager order: in insertion order, each
// constraint runs after every constraint whose destination is one of its
// dependencies (the source, plus the destination's parent for aim) or an
// ancestor of one. Constraints in a cycle run in insertion order.
void ConstraintSystem::sort(const RigNodes& nodes) {
  const uint32_t n = count();
  std::vector<uint8_t> state(n, 0);  // 0 new, 1 tried, 2 done
  order_.clear();
  order_.reserve(n);
  auto process = [&](auto&& self, uint32_t i) -> void {
    if (state[i] != 0) return;
    state[i] = 1;
    const Constraint& c = constraints_[i];
    int32_t deps[2] = {static_cast<int32_t>(c.source), -1};
    if (c.type == VRM_CONSTRAINT_AIM) deps[1] = nodes.parents[c.destination];
    for (int32_t dep : deps) {
      if (dep < 0) continue;
      int32_t chain[256];
      int depth = 0;
      for (int32_t a = dep; a >= 0 && depth < 256; a = nodes.parents[a]) chain[depth++] = a;
      for (int k = depth - 1; k >= 0; --k) {
        for (uint32_t j = 0; j < n; ++j) {
          if (constraints_[j].destination == static_cast<uint32_t>(chain[k])) self(self, j);
        }
      }
    }
    state[i] = 2;
    order_.push_back(i);
  };
  for (uint32_t i = 0; i < n; ++i) process(process, i);
  sorted_ = true;
}

void ConstraintSystem::update(const RigNodes& nodes) {
  if (!sorted_) sort(nodes);
  for (uint32_t i : order_) {
    const Constraint& c = constraints_[i];
    const float weight = weights_[i];
    const Quat src = rotationAt(nodes.trs, c.source);
    Quat target;
    if (c.type == VRM_CONSTRAINT_ROTATION) {
      target = math::mul(c.dstRest, math::mul(math::conjugate(c.srcRest), src));
    } else if (c.type == VRM_CONSTRAINT_ROLL) {
      const Quat delta =
          math::mul(math::mul(math::conjugate(c.dstRest), src), math::mul(math::conjugate(c.srcRest), c.dstRest));
      const Vec3 n1 = math::rotate(delta, c.axis);
      target = math::mul(math::mul(c.dstRest, math::fromUnitVectors(n1, c.axis)), delta);
    } else {
      const Mat4 parentWorld = worldOf(nodes, nodes.parents[c.destination]);
      const Quat parent = math::rotationOf(parentWorld);
      const Vec3 dstPos = math::transformPoint(parentWorld, math::load3(nodes.trs + size_t(c.destination) * 10));
      const Vec3 srcPos = math::position(worldOf(nodes, static_cast<int32_t>(c.source)));
      const Vec3 a0 = math::rotate(parent, math::rotate(c.dstRest, c.axis));
      const Vec3 a1 = math::normalize(srcPos - dstPos);
      target = math::mul(math::mul(math::mul(math::conjugate(parent), math::fromUnitVectors(a0, a1)), parent), c.dstRest);
    }
    setRotation(nodes.trs, c.destination, math::slerp(c.dstRest, target, weight));
  }
}

// ---------------------------------------------------------------------------
// Look-at

void lookAtYawPitch(const LookAt& lookAt, const Mat4& headWorld, const float* target, float& yaw, float& pitch) {
  const Quat diffInverse = math::mul(lookAt.restHeadWorld, math::conjugate(math::rotationOf(headWorld)));
  const Vec3 headPos = math::transformPoint(headWorld, lookAt.offset);
  const Vec3 dir = math::normalize(math::rotate(diffInverse, math::load3(target) - headPos));
  float azFrom, altFrom, azTo, altTo;
  azimuthAltitude(lookAt.faceFront, azFrom, altFrom);
  azimuthAltitude(dir, azTo, altTo);
  yaw = kDeg * sanitizeAngle(azTo - azFrom);
  pitch = kDeg * sanitizeAngle(altFrom - altTo);
}

Quat lookAtEyeRotation(const LookAt& lookAt, float yaw, float pitch, bool left) {
  const float* inner = lookAt.rangeMaps;
  const float* outer = lookAt.rangeMaps + 2;
  const float* down = lookAt.rangeMaps + 4;
  const float* up = lookAt.rangeMaps + 6;
  const float x = pitch < 0 ? -kRad * rangeMap(down, -pitch) : kRad * rangeMap(up, pitch);
  float y;
  if (left) {
    y = yaw < 0 ? -kRad * rangeMap(inner, -yaw) : kRad * rangeMap(outer, yaw);
  } else {
    y = yaw < 0 ? -kRad * rangeMap(outer, -yaw) : kRad * rangeMap(inner, yaw);
  }
  const Quat q = math::fromEulerYXZ(x, y, 0);
  const Vec3 f = lookAt.faceFront;
  if (f.x * f.x + f.y * f.y + (f.z - 1) * (f.z - 1) < 0.01f) return q;
  // Rotate into the face-front frame: Euler (0, pi / 2 + azimuth, altitude) in 'YZX' order.
  float azimuth, altitude;
  azimuthAltitude(f, azimuth, altitude);
  const Quat front = math::mul(math::axisAngle(0, 1, 0, 0.5f * kPi + azimuth), math::axisAngle(0, 0, 1, altitude));
  return math::mul(math::mul(front, q), math::conjugate(front));
}

void lookAtExpressionWeights(const LookAt& lookAt, float yaw, float pitch, float out[4]) {
  const float* outer = lookAt.rangeMaps + 2;
  const float* down = lookAt.rangeMaps + 4;
  const float* up = lookAt.rangeMaps + 6;
  // three-vrm's expression applier uses the outer map in both directions
  // and the "up" map for looking up when the pitch is negative.
  if (pitch < 0) {
    out[0] = rangeMap(up, -pitch);
    out[1] = 0;
  } else {
    out[0] = 0;
    out[1] = rangeMap(down, pitch);
  }
  if (yaw < 0) {
    out[2] = 0;
    out[3] = rangeMap(outer, -yaw);
  } else {
    out[2] = rangeMap(outer, yaw);
    out[3] = 0;
  }
}

// ---------------------------------------------------------------------------
// Animation clips

bool buildClip(const vrm_clip_desc& desc, Clip& clip) {
  if (desc.trackCount > 65536 || (desc.trackCount && !desc.tracks) || desc.expressionCount > 65536) return false;
  if (!std::isfinite(desc.restHipsY) || !std::isfinite(desc.duration) || desc.duration < 0) return false;
  clip.tracks.clear();
  clip.duration = 0;
  clip.restHipsY = desc.restHipsY;
  clip.expressionCount = desc.expressionCount;
  for (uint32_t i = 0; i < desc.trackCount; ++i) {
    const vrm_track_desc& t = desc.tracks[i];
    if (t.channel >= VRM_CHANNEL_EXPRESSION + desc.expressionCount) return false;
    if (t.interpolation > VRM_INTERPOLATION_CUBICSPLINE || t.keyCount == 0 || t.keyCount > (1u << 22)) return false;
    if (!t.times || !t.values) return false;
    Track track;
    track.channel = t.channel;
    track.interpolation = t.interpolation;
    track.width = t.channel < VRM_CHANNEL_HIPS_POSITION || t.channel == VRM_CHANNEL_LOOK_AT ? 4
                  : t.channel == VRM_CHANNEL_HIPS_POSITION                                  ? 3
                                                                                           : 1;
    track.times.assign(t.times, t.times + t.keyCount);
    for (uint32_t k = 0; k < t.keyCount; ++k) {
      if (!std::isfinite(track.times[k]) || (k > 0 && track.times[k] < track.times[k - 1])) return false;
    }
    const size_t valueCount = size_t(t.keyCount) * track.width * (t.interpolation == VRM_INTERPOLATION_CUBICSPLINE ? 3 : 1);
    track.values.assign(t.values, t.values + valueCount);
    for (float v : track.values) {
      if (!std::isfinite(v)) return false;
    }
    clip.duration = std::max(clip.duration, track.times.back());
    clip.tracks.push_back(std::move(track));
  }
  if (desc.duration > 0) clip.duration = desc.duration;
  return true;
}

void sampleTrack(const Track& track, float time, float* out) {
  const uint32_t w = track.width;
  const bool cubic = track.interpolation == VRM_INTERPOLATION_CUBICSPLINE;
  const uint32_t stride = cubic ? w * 3 : w;
  const uint32_t valueOffset = cubic ? w : 0;
  const size_t n = track.times.size();
  auto copyKey = [&](size_t k) {
    for (uint32_t c = 0; c < w; ++c) out[c] = track.values[k * stride + valueOffset + c];
  };
  if (n == 1 || time <= track.times[0]) return copyKey(0);
  if (time >= track.times[n - 1]) return copyKey(n - 1);
  const size_t i1 = static_cast<size_t>(std::upper_bound(track.times.begin(), track.times.end(), time) - track.times.begin());
  const size_t i0 = i1 - 1;
  if (track.interpolation == VRM_INTERPOLATION_STEP) return copyKey(i0);
  const float t0 = track.times[i0], t1 = track.times[i1];
  const float td = t1 - t0;
  const float alpha = td > 0 ? (time - t0) / td : 0;
  const float* v0 = &track.values[i0 * stride];
  const float* v1 = &track.values[i1 * stride];
  if (cubic) {
    // glTF cubic Hermite spline, as three.js GLTFCubicSplineInterpolant.
    const float pp = alpha * alpha, ppp = pp * alpha;
    const float s2 = -2 * ppp + 3 * pp;
    const float s3 = ppp - pp;
    const float s0 = 1 - s2;
    const float s1 = s3 - pp + alpha;
    for (uint32_t c = 0; c < w; ++c) {
      const float p0 = v0[w + c];
      const float m0 = v0[2 * w + c] * td;
      const float p1 = v1[w + c];
      const float m1 = v1[c] * td;
      out[c] = s0 * p0 + s1 * m0 + s2 * p1 + s3 * m1;
    }
    if (w == 4) {
      const Quat q = math::normalize({out[0], out[1], out[2], out[3]});
      out[0] = q.x, out[1] = q.y, out[2] = q.z, out[3] = q.w;
    }
    return;
  }
  if (w == 4) {
    const Quat q = math::slerp({v0[0], v0[1], v0[2], v0[3]}, {v1[0], v1[1], v1[2], v1[3]}, alpha);
    out[0] = q.x, out[1] = q.y, out[2] = q.z, out[3] = q.w;
    return;
  }
  for (uint32_t c = 0; c < w; ++c) out[c] = v0[c] + (v1[c] - v0[c]) * alpha;
}

}  // namespace vrmjs
