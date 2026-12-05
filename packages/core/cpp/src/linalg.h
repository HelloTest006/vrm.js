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

}  // namespace vrmjs::math
