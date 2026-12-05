/**
 * Splits a column-major 4x4 affine matrix into translation, rotation
 * quaternion (xyzw) and scale, written to `out` as 10 floats.
 */
export function decompose(m: ArrayLike<number>, out: Float32Array | number[]): void {
  let sx = Math.hypot(m[0]!, m[1]!, m[2]!);
  const sy = Math.hypot(m[4]!, m[5]!, m[6]!);
  const sz = Math.hypot(m[8]!, m[9]!, m[10]!);
  // A negative determinant means a mirror; fold it into the X scale.
  const det =
    m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) -
    m[4]! * (m[1]! * m[10]! - m[2]! * m[9]!) +
    m[8]! * (m[1]! * m[6]! - m[2]! * m[5]!);
  if (det < 0) sx = -sx;

  out[0] = m[12]!;
  out[1] = m[13]!;
  out[2] = m[14]!;

  const ix = sx === 0 ? 0 : 1 / sx;
  const iy = sy === 0 ? 0 : 1 / sy;
  const iz = sz === 0 ? 0 : 1 / sz;
  const r00 = m[0]! * ix, r10 = m[1]! * ix, r20 = m[2]! * ix;
  const r01 = m[4]! * iy, r11 = m[5]! * iy, r21 = m[6]! * iy;
  const r02 = m[8]! * iz, r12 = m[9]! * iz, r22 = m[10]! * iz;

  // Rotation matrix to quaternion (Shepperd's method).
  const trace = r00 + r11 + r22;
  let x: number, y: number, z: number, w: number;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    w = 0.25 / s;
    x = (r21 - r12) * s;
    y = (r02 - r20) * s;
    z = (r10 - r01) * s;
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(1 + r00 - r11 - r22);
    w = (r21 - r12) / s;
    x = 0.25 * s;
    y = (r01 + r10) / s;
    z = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(1 + r11 - r00 - r22);
    w = (r02 - r20) / s;
    x = (r01 + r10) / s;
    y = 0.25 * s;
    z = (r12 + r21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + r22 - r00 - r11);
    w = (r10 - r01) / s;
    x = (r02 + r20) / s;
    y = (r12 + r21) / s;
    z = 0.25 * s;
  }
  out[3] = x;
  out[4] = y;
  out[5] = z;
  out[6] = w;
  out[7] = sx;
  out[8] = sy;
  out[9] = sz;
}
