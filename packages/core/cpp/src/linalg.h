// Small column-major matrix helpers. Matrices are float[16] with element
// (row r, column c) at index c * 4 + r, matching WGSL and glTF.
#pragma once

#include <cmath>
#include <cstring>

namespace vrmjs::math {

struct Mat4 {
  float m[16];

  static Mat4 identity() {
    Mat4 r{};
    r.m[0] = r.m[5] = r.m[10] = r.m[15] = 1.0f;
    return r;
  }
};

inline void mul(const float* a, const float* b, float* out) {
  float r[16];
  for (int c = 0; c < 4; ++c) {
    const float b0 = b[c * 4 + 0], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3];
    r[c * 4 + 0] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    r[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    r[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    r[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  std::memcpy(out, r, sizeof r);
}

inline Mat4 mul(const Mat4& a, const Mat4& b) {
  Mat4 r;
  mul(a.m, b.m, r.m);
  return r;
}

// Translation, rotation quaternion (x, y, z, w) and scale, as glTF stores them.
inline Mat4 compose(const float* t, const float* q, const float* s) {
  const float x = q[0], y = q[1], z = q[2], w = q[3];
  const float xx = x * x, yy = y * y, zz = z * z;
  const float xy = x * y, xz = x * z, yz = y * z;
  const float wx = w * x, wy = w * y, wz = w * z;
  Mat4 r;
  r.m[0] = (1 - 2 * (yy + zz)) * s[0];
  r.m[1] = (2 * (xy + wz)) * s[0];
  r.m[2] = (2 * (xz - wy)) * s[0];
  r.m[3] = 0;
  r.m[4] = (2 * (xy - wz)) * s[1];
  r.m[5] = (1 - 2 * (xx + zz)) * s[1];
  r.m[6] = (2 * (yz + wx)) * s[1];
  r.m[7] = 0;
  r.m[8] = (2 * (xz + wy)) * s[2];
  r.m[9] = (2 * (yz - wx)) * s[2];
  r.m[10] = (1 - 2 * (xx + yy)) * s[2];
  r.m[11] = 0;
  r.m[12] = t[0];
  r.m[13] = t[1];
  r.m[14] = t[2];
  r.m[15] = 1;
  return r;
}

// Right-handed perspective projection with WebGPU's 0..1 depth range.
inline Mat4 perspective(float fovY, float aspect, float near, float far) {
  const float f = 1.0f / std::tan(fovY * 0.5f);
  Mat4 r{};
  r.m[0] = f / aspect;
  r.m[5] = f;
  r.m[10] = far / (near - far);
  r.m[11] = -1.0f;
  r.m[14] = near * far / (near - far);
  return r;
}

// View matrix looking from `eye` towards `target` with +Y up.
inline Mat4 lookAt(const float* eye, const float* target) {
  float z[3] = {eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]};
  float len = std::sqrt(z[0] * z[0] + z[1] * z[1] + z[2] * z[2]);
  if (len < 1e-8f) {
    z[0] = 0, z[1] = 0, z[2] = 1;
  } else {
    z[0] /= len, z[1] /= len, z[2] /= len;
  }
  // Fall back to +Z as the up hint when looking straight up or down.
  float up[3] = {0, 1, 0};
  if (std::fabs(z[1]) > 0.9999f) up[1] = 0, up[2] = 1;
  float x[3] = {up[1] * z[2] - up[2] * z[1], up[2] * z[0] - up[0] * z[2], up[0] * z[1] - up[1] * z[0]};
  len = std::sqrt(x[0] * x[0] + x[1] * x[1] + x[2] * x[2]);
  x[0] /= len, x[1] /= len, x[2] /= len;
  const float y[3] = {z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]};

  Mat4 r;
  r.m[0] = x[0], r.m[1] = y[0], r.m[2] = z[0], r.m[3] = 0;
  r.m[4] = x[1], r.m[5] = y[1], r.m[6] = z[1], r.m[7] = 0;
  r.m[8] = x[2], r.m[9] = y[2], r.m[10] = z[2], r.m[11] = 0;
  r.m[12] = -(x[0] * eye[0] + x[1] * eye[1] + x[2] * eye[2]);
  r.m[13] = -(y[0] * eye[0] + y[1] * eye[1] + y[2] * eye[2]);
  r.m[14] = -(z[0] * eye[0] + z[1] * eye[1] + z[2] * eye[2]);
  r.m[15] = 1;
  return r;
}

// ---- Quaternions (x, y, z, w) ----

struct Quat {
  float x, y, z, w;
  static Quat identity() { return {0, 0, 0, 1}; }
};

// Hamilton product: applying the result rotates by b, then by a.
inline Quat mul(const Quat& a, const Quat& b) {
  return {
      a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
      a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
      a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
      a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

// Inverse of a unit quaternion.
inline Quat conjugate(const Quat& q) { return {-q.x, -q.y, -q.z, q.w}; }

inline Quat normalize(const Quat& q) {
  const float len = std::sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
  if (len < 1e-12f) return Quat::identity();
  return {q.x / len, q.y / len, q.z / len, q.w / len};
}

// Rotation part of an affine matrix (scale removed from each column).
inline Quat rotationOf(const Mat4& mat) {
  const float* m = mat.m;
  float sx = std::sqrt(m[0] * m[0] + m[1] * m[1] + m[2] * m[2]);
  const float sy = std::sqrt(m[4] * m[4] + m[5] * m[5] + m[6] * m[6]);
  const float sz = std::sqrt(m[8] * m[8] + m[9] * m[9] + m[10] * m[10]);
  const float det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) +
                    m[8] * (m[1] * m[6] - m[2] * m[5]);
  if (det < 0) sx = -sx;
  const float ix = sx == 0 ? 0 : 1 / sx, iy = sy == 0 ? 0 : 1 / sy, iz = sz == 0 ? 0 : 1 / sz;
  const float r00 = m[0] * ix, r10 = m[1] * ix, r20 = m[2] * ix;
  const float r01 = m[4] * iy, r11 = m[5] * iy, r21 = m[6] * iy;
  const float r02 = m[8] * iz, r12 = m[9] * iz, r22 = m[10] * iz;
  const float trace = r00 + r11 + r22;
  Quat q;
  if (trace > 0) {
    const float s = 0.5f / std::sqrt(trace + 1);
    q = {(r21 - r12) * s, (r02 - r20) * s, (r10 - r01) * s, 0.25f / s};
  } else if (r00 > r11 && r00 > r22) {
    const float s = 2 * std::sqrt(1 + r00 - r11 - r22);
    q = {0.25f * s, (r01 + r10) / s, (r02 + r20) / s, (r21 - r12) / s};
  } else if (r11 > r22) {
    const float s = 2 * std::sqrt(1 + r11 - r00 - r22);
    q = {(r01 + r10) / s, 0.25f * s, (r12 + r21) / s, (r02 - r20) / s};
  } else {
    const float s = 2 * std::sqrt(1 + r22 - r00 - r11);
    q = {(r02 + r20) / s, (r12 + r21) / s, 0.25f * s, (r10 - r01) / s};
  }
  return normalize(q);
}

// Inverse of an affine matrix (rotation, scale, translation; no projection).
inline Mat4 inverseAffine(const Mat4& mat) {
  const float* m = mat.m;
  const float a = m[0], b = m[4], c = m[8];
  const float d = m[1], e = m[5], f = m[9];
  const float g = m[2], h = m[6], i = m[10];
  const float A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const float det = a * A + b * B + c * C;
  Mat4 r = Mat4::identity();
  if (std::fabs(det) < 1e-20f) return r;
  const float inv = 1.0f / det;
  r.m[0] = A * inv;
  r.m[1] = B * inv;
  r.m[2] = C * inv;
  r.m[4] = -(b * i - c * h) * inv;
  r.m[5] = (a * i - c * g) * inv;
  r.m[6] = -(a * h - b * g) * inv;
  r.m[8] = (b * f - c * e) * inv;
  r.m[9] = -(a * f - c * d) * inv;
  r.m[10] = (a * e - b * d) * inv;
  const float tx = m[12], ty = m[13], tz = m[14];
  r.m[12] = -(r.m[0] * tx + r.m[4] * ty + r.m[8] * tz);
  r.m[13] = -(r.m[1] * tx + r.m[5] * ty + r.m[9] * tz);
  r.m[14] = -(r.m[2] * tx + r.m[6] * ty + r.m[10] * tz);
  return r;
}

inline void transformPoint(const Mat4& mat, const float* p, float* out) {
  const float* m = mat.m;
  const float x = p[0], y = p[1], z = p[2];
  out[0] = m[0] * x + m[4] * y + m[8] * z + m[12];
  out[1] = m[1] * x + m[5] * y + m[9] * z + m[13];
  out[2] = m[2] * x + m[6] * y + m[10] * z + m[14];
}

// ---- Vectors and rotation helpers (three.js semantics) ----

struct Vec3 {
  float x, y, z;
};

inline Vec3 operator+(Vec3 a, Vec3 b) { return {a.x + b.x, a.y + b.y, a.z + b.z}; }
inline Vec3 operator-(Vec3 a, Vec3 b) { return {a.x - b.x, a.y - b.y, a.z - b.z}; }
inline Vec3 operator*(Vec3 a, float s) { return {a.x * s, a.y * s, a.z * s}; }
inline float dot(Vec3 a, Vec3 b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
inline float length(Vec3 a) { return std::sqrt(dot(a, a)); }
inline Vec3 load3(const float* p) { return {p[0], p[1], p[2]}; }
inline void store3(Vec3 v, float* p) { p[0] = v.x, p[1] = v.y, p[2] = v.z; }

// three.js Vector3.normalize: a zero vector stays zero.
inline Vec3 normalize(Vec3 a) {
  const float len = length(a);
  return len > 0 ? a * (1.0f / len) : a;
}

inline Vec3 position(const Mat4& m) { return {m.m[12], m.m[13], m.m[14]}; }

inline Vec3 transformPoint(const Mat4& m, Vec3 p) {
  const float* e = m.m;
  return {e[0] * p.x + e[4] * p.y + e[8] * p.z + e[12], e[1] * p.x + e[5] * p.y + e[9] * p.z + e[13],
          e[2] * p.x + e[6] * p.y + e[10] * p.z + e[14]};
}

// Rotates `v` by the unit quaternion `q`.
inline Vec3 rotate(const Quat& q, Vec3 v) {
  const float tx = 2 * (q.y * v.z - q.z * v.y);
  const float ty = 2 * (q.z * v.x - q.x * v.z);
  const float tz = 2 * (q.x * v.y - q.y * v.x);
  return {v.x + q.w * tx + q.y * tz - q.z * ty, v.y + q.w * ty + q.z * tx - q.x * tz,
          v.z + q.w * tz + q.x * ty - q.y * tx};
}

// three.js Quaternion.setFromUnitVectors.
inline Quat fromUnitVectors(Vec3 from, Vec3 to) {
  float r = dot(from, to) + 1.0f;
  Quat q;
  if (r < 1e-8f) {
    r = 0;
    if (std::fabs(from.x) > std::fabs(from.z)) {
      q = {-from.y, from.x, 0, r};
    } else {
      q = {0, -from.z, from.y, r};
    }
  } else {
    q = {from.y * to.z - from.z * to.y, from.z * to.x - from.x * to.z, from.x * to.y - from.y * to.x, r};
  }
  return normalize(q);
}

// three.js Quaternion.slerp: shortest path from `a` (t = 0) to `b` (t = 1).
inline Quat slerp(const Quat& a, const Quat& b, float t) {
  if (t == 0) return a;
  if (t == 1) return b;
  float cosHalf = a.w * b.w + a.x * b.x + a.y * b.y + a.z * b.z;
  Quat c = b;
  if (cosHalf < 0) {
    c = {-b.x, -b.y, -b.z, -b.w};
    cosHalf = -cosHalf;
  }
  if (cosHalf >= 1.0f) return a;
  const float sqrSinHalf = 1.0f - cosHalf * cosHalf;
  if (sqrSinHalf <= 1.1920929e-7f) {
    const float s = 1 - t;
    return normalize({s * a.x + t * c.x, s * a.y + t * c.y, s * a.z + t * c.z, s * a.w + t * c.w});
  }
  const float sinHalf = std::sqrt(sqrSinHalf);
  const float halfTheta = std::atan2(sinHalf, cosHalf);
  const float ra = std::sin((1 - t) * halfTheta) / sinHalf;
  const float rb = std::sin(t * halfTheta) / sinHalf;
  return {a.x * ra + c.x * rb, a.y * ra + c.y * rb, a.z * ra + c.z * rb, a.w * ra + c.w * rb};
}

inline Quat axisAngle(float x, float y, float z, float angle) {
  const float s = std::sin(angle * 0.5f);
  return {x * s, y * s, z * s, std::cos(angle * 0.5f)};
}

// Euler angles (radians) applied in three.js 'YXZ' order: q = qy * qx * qz.
inline Quat fromEulerYXZ(float x, float y, float z) {
  return mul(mul(axisAngle(0, 1, 0, y), axisAngle(1, 0, 0, x)), axisAngle(0, 0, 1, z));
}

// three.js Euler.setFromQuaternion(q, 'YXZ'): returns (x, y, z) in radians.
inline Vec3 eulerYXZ(const Quat& q) {
  const float x = q.x, y = q.y, z = q.z, w = q.w;
  const float m11 = 1 - 2 * (y * y + z * z), m13 = 2 * (x * z + w * y);
  const float m21 = 2 * (x * y + w * z), m22 = 1 - 2 * (x * x + z * z), m23 = 2 * (y * z - w * x);
  const float m31 = 2 * (x * z - w * y), m33 = 1 - 2 * (x * x + y * y);
  const float clamped = m23 < -1 ? -1 : (m23 > 1 ? 1 : m23);
  Vec3 e;
  e.x = std::asin(-clamped);
  if (std::fabs(m23) < 0.9999999f) {
    e.y = std::atan2(m13, m33);
    e.z = std::atan2(m21, m22);
  } else {
    e.y = std::atan2(-m31, m11);
    e.z = 0;
  }
  return e;
}

}  // namespace vrmjs::math
