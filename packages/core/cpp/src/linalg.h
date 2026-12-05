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

}  // namespace vrmjs::math
