// Retargeting: an animation made for some other humanoid rig (a Mixamo
// character, a motion-capture skeleton, a glTF model) turned into tracks in
// VRM's normalized humanoid space, which play on any avatar.
import { HUMAN_BONE_PARENTS, type AnimationInterpolation, type VrmAnimationData } from './animation.ts';
import { HUMAN_BONES, type HumanBoneName } from './vrm.ts';

/** A node of a rig at rest: its parent (-1 for none) and its local transform. */
export interface RigNode {
  name: string;
  parent: number;
  translation: readonly number[];
  /** xyzw. */
  rotation: readonly number[];
  scale: readonly number[];
}

export interface RigTrack {
  times: Float32Array;
  /** Local values per key (x3 for cubic splines): 4 floats for rotations, 3 for translations. */
  values: Float32Array;
  interpolation: AnimationInterpolation;
}

export interface RigClip {
  name: string;
  /** Rotation and translation tracks by node index. */
  rotations: Map<number, RigTrack>;
  translations: Map<number, RigTrack>;
}

/** A skeleton and the animations made for it, as a file gave them. */
export interface Rig {
  nodes: RigNode[];
  clips: RigClip[];
  /** The humanoid bones, when the file says which nodes they are. */
  humanBones?: Map<HumanBoneName, number>;
}

export interface RetargetOptions {
  /**
   * Which node is which humanoid bone, by node name, for rigs whose names
   * are not recognised (or are recognised wrongly). Bones not listed are
   * still guessed from the names; `null` leaves a bone out.
   */
  bones?: Partial<Record<HumanBoneName, string | null>>;
}

type Quat = [number, number, number, number];
type Vec3 = [number, number, number];
type Mat4 = Float64Array;

function compose(t: ArrayLike<number>, q: ArrayLike<number>, s: ArrayLike<number>): Mat4 {
  const x = q[0]!, y = q[1]!, z = q[2]!, w = q[3]!;
  const m = new Float64Array(16);
  m[0] = (1 - 2 * (y * y + z * z)) * s[0]!;
  m[1] = 2 * (x * y + w * z) * s[0]!;
  m[2] = 2 * (x * z - w * y) * s[0]!;
  m[4] = 2 * (x * y - w * z) * s[1]!;
  m[5] = (1 - 2 * (x * x + z * z)) * s[1]!;
  m[6] = 2 * (y * z + w * x) * s[1]!;
  m[8] = 2 * (x * z + w * y) * s[2]!;
  m[9] = 2 * (y * z - w * x) * s[2]!;
  m[10] = (1 - 2 * (x * x + y * y)) * s[2]!;
  m[12] = t[0]!;
  m[13] = t[1]!;
  m[14] = t[2]!;
  m[15] = 1;
  return m;
}

function multiply(a: Mat4, b: Mat4): Mat4 {
  const r = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let row = 0; row < 4; row++) {
      r[c * 4 + row] = a[row]! * b[c * 4]! + a[4 + row]! * b[c * 4 + 1]! + a[8 + row]! * b[c * 4 + 2]! + a[12 + row]! * b[c * 4 + 3]!;
    }
  }
  return r;
}

/** Rotation of an affine matrix, scale removed. */
function rotationOf(m: ArrayLike<number>): Quat {
  let sx = Math.hypot(m[0]!, m[1]!, m[2]!) || 1;
  const sy = Math.hypot(m[4]!, m[5]!, m[6]!) || 1;
  const sz = Math.hypot(m[8]!, m[9]!, m[10]!) || 1;
  const det = m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) - m[4]! * (m[1]! * m[10]! - m[2]! * m[9]!) + m[8]! * (m[1]! * m[6]! - m[2]! * m[5]!);
  if (det < 0) sx = -sx;
  const r00 = m[0]! / sx, r10 = m[1]! / sx, r20 = m[2]! / sx;
  const r01 = m[4]! / sy, r11 = m[5]! / sy, r21 = m[6]! / sy;
  const r02 = m[8]! / sz, r12 = m[9]! / sz, r22 = m[10]! / sz;
  const trace = r00 + r11 + r22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return [(r21 - r12) * s, (r02 - r20) * s, (r10 - r01) * s, 0.25 / s];
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(1 + r00 - r11 - r22);
    return [0.25 * s, (r01 + r10) / s, (r02 + r20) / s, (r21 - r12) / s];
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(1 + r11 - r00 - r22);
    return [(r01 + r10) / s, 0.25 * s, (r12 + r21) / s, (r02 - r20) / s];
  }
  const s = 2 * Math.sqrt(1 + r22 - r00 - r11);
  return [(r02 + r20) / s, (r12 + r21) / s, 0.25 * s, (r10 - r01) / s];
}

function qmul(a: ArrayLike<number>, b: ArrayLike<number>): Quat {
  const ax = a[0]!, ay = a[1]!, az = a[2]!, aw = a[3]!;
  const bx = b[0]!, by = b[1]!, bz = b[2]!, bw = b[3]!;
  return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
}

const conjugate = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];

function rotate(q: Quat, v: ArrayLike<number>): Vec3 {
  const [x, y, z, w] = q;
  const vx = v[0]!, vy = v[1]!, vz = v[2]!;
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [vx + w * tx + y * tz - z * ty, vy + w * ty + z * tx - x * tz, vz + w * tz + x * ty - y * tx];
}

const subtract = (a: ArrayLike<number>, b: ArrayLike<number>): Vec3 => [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
function normalize(v: Vec3): Vec3 | null {
  const length = Math.hypot(v[0], v[1], v[2]);
  return length > 1e-9 ? [v[0] / length, v[1] / length, v[2] / length] : null;
}

/** The rotation that turns unit vector `a` onto unit vector `b` the short way. */
function shortestArc(a: Vec3, b: Vec3): Quat {
  const d = dot(a, b);
  if (d < -0.999999) {
    // Opposite: half a turn about any axis square to `a`.
    const axis = normalize(Math.abs(a[0]) < 0.9 ? [0, -a[2], a[1]] : [-a[2], 0, a[0]])!;
    return [axis[0], axis[1], axis[2], 0];
  }
  const q: Quat = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0], 1 + d];
  const length = Math.hypot(...q);
  return [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
}

/** The world axis (as a signed unit vector) nearest to `v`, leaving out the axis `not`. */
function nearestAxis(v: Vec3, not = -1): Vec3 {
  let best = not === 0 ? 1 : 0;
  for (let i = 0; i < 3; i++) if (i !== not && Math.abs(v[i]!) > Math.abs(v[best]!)) best = i;
  const axis: Vec3 = [0, 0, 0];
  axis[best] = v[best]! < 0 ? -1 : 1;
  return axis;
}

// ---- Reading tracks at any time ---------------------------------------------------

/** A track's value at a time: 4 numbers of a rotation or 3 of a translation, by the track's own interpolation. */
function sampleTrack(track: RigTrack, t: number, size: 3 | 4): number[] {
  const { times, values } = track;
  const cubic = track.interpolation === 'CUBICSPLINE';
  const stride = cubic ? size * 3 : size;
  // A cubic spline's key is three values: the tangent in, the value, the tangent out.
  const at = (k: number): number => k * stride + (cubic ? size : 0);
  const key = (k: number): number[] => Array.from(values.subarray(at(k), at(k) + size));
  const last = times.length - 1;
  if (last < 0) return size === 4 ? [0, 0, 0, 1] : [0, 0, 0];
  if (t <= times[0]!) return key(0);
  if (t >= times[last]!) return key(last);
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= t) lo = mid;
    else hi = mid;
  }
  if (track.interpolation === 'STEP') return key(lo);
  const span = times[hi]! - times[lo]!;
  const f = (t - times[lo]!) / span;
  const a = key(lo);
  const b = key(hi);
  let out: number[];
  if (cubic) {
    const f2 = f * f;
    const f3 = f2 * f;
    out = a.map((v, i) => (2 * f3 - 3 * f2 + 1) * v + (f3 - 2 * f2 + f) * span * values[at(lo) + size + i]! + (3 * f2 - 2 * f3) * b[i]! + (f3 - f2) * span * values[at(hi) - size + i]!);
  } else if (size === 4) {
    // The short way round the sphere, at an even pace.
    let d = a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]! + a[3]! * b[3]!;
    const sign = d < 0 ? -1 : 1;
    d = Math.abs(d);
    const angle = Math.acos(Math.min(1, d));
    const wa = d > 0.9995 ? 1 - f : Math.sin((1 - f) * angle) / Math.sin(angle);
    const wb = (d > 0.9995 ? f : Math.sin(f * angle) / Math.sin(angle)) * sign;
    out = a.map((v, i) => v * wa + b[i]! * wb);
  } else {
    out = a.map((v, i) => v + (b[i]! - v) * f);
  }
  if (size === 4) {
    const length = Math.hypot(...out) || 1;
    out = out.map((v) => v / length);
  }
  return out;
}

/**
 * The times to make keys at for something that several tracks move together: every time
 * any of them has a key, when straight lines join their keys; sixty a second otherwise.
 */
function keyTimes(tracks: RigTrack[]): Float32Array {
  const filled = tracks.filter((track) => track.times.length > 0);
  if (filled.every((track) => track.interpolation === 'LINEAR')) {
    const all = new Set<number>();
    for (const track of filled) track.times.forEach((t) => all.add(t));
    return Float32Array.from([...all].sort((a, b) => a - b));
  }
  const start = Math.min(...filled.map((track) => track.times[0]!));
  const stop = Math.max(...filled.map((track) => track.times[track.times.length - 1]!));
  const count = Math.max(1, Math.ceil((stop - start) * 60));
  return Float32Array.from({ length: count + 1 }, (_, i) => start + ((stop - start) * i) / count);
}

// ---- Which node is which bone -------------------------------------------------

const DROPPED = new Set(['mixamorig', 'bip', 'bip001', 'bip01', 'biped', 'j', 'def', 'bone', 'jnt', 'joint', 'c', 'sec', 'valve', 'rig', 'character1', 'skeleton']);
const FINGERS: Record<string, string> = { thumb: 'Thumb', index: 'Index', middle: 'Middle', mid: 'Middle', ring: 'Ring', pinky: 'Little', little: 'Little' };
const LIMBS: Record<string, string> = {
  shoulder: 'Shoulder', clavicle: 'Shoulder', collar: 'Shoulder',
  arm: 'UpperArm', upperarm: 'UpperArm', uparm: 'UpperArm',
  forearm: 'LowerArm', lowerarm: 'LowerArm', elbow: 'LowerArm',
  hand: 'Hand', wrist: 'Hand',
  upleg: 'UpperLeg', upperleg: 'UpperLeg', thigh: 'UpperLeg', hip: 'UpperLeg',
  leg: 'LowerLeg', lowerleg: 'LowerLeg', calf: 'LowerLeg', shin: 'LowerLeg', knee: 'LowerLeg',
  foot: 'Foot', ankle: 'Foot',
  shldr: 'UpperArm', thigh1: 'UpperLeg',
  toe: 'Toes', toes: 'Toes', toebase: 'Toes', toe0: 'Toes', ball: 'Toes',
};
const LOWERED = new Map<string, HumanBoneName>(HUMAN_BONES.map((bone) => [bone.toLowerCase(), bone]));

/** A node name taken apart: its side, if it has one, and the rest in lower case ('mixamorig:LeftForeArm' -> left, 'forearm'). */
function parseName(name: string): { side: 'left' | 'right' | null; base: string } {
  const last = name.split(/[:|]/).pop()!;
  const words = last
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  let side: 'left' | 'right' | null = null;
  const rest: string[] = [];
  for (const word of words) {
    if (word === 'left' || word === 'l') side ??= 'left';
    else if (word === 'right' || word === 'r') side ??= 'right';
    else if (!DROPPED.has(word)) rest.push(word);
  }
  let base = rest.join('');
  // 'lefthand' written as one word, and the 'L'/'R' some rigs glue on the front or the end.
  const glued = /^(left|right)(.+)$/.exec(base);
  if (!side && glued) {
    side = glued[1] as 'left' | 'right';
    base = glued[2]!;
  }
  return { side, base };
}

function limbBone(side: 'left' | 'right', base: string): HumanBoneName | undefined {
  const limb = LIMBS[base];
  if (limb) return `${side}${limb}` as HumanBoneName;
  // Fingers: 'handthumb1', 'index2', 'indexproximal', 'thumb0'...
  const finger = /^(?:hand|finger)?(thumb|index|middle|mid|ring|pinky|little)(?:finger)?(\d|metacarpal|proximal|intermediate|distal)$/.exec(base);
  if (!finger) return undefined;
  const name = FINGERS[finger[1]!]!;
  const part = finger[2]!;
  const order = name === 'Thumb' ? ['Metacarpal', 'Proximal', 'Distal'] : ['Proximal', 'Intermediate', 'Distal'];
  let which: string | undefined;
  if (/\d/.test(part)) which = order[Math.max(0, Number(part) - 1)];
  else which = order.find((o) => o.toLowerCase() === part) ?? (name === 'Thumb' && part === 'intermediate' ? 'Proximal' : undefined);
  // Unity's thumb names (proximal, intermediate, distal) are VRM's metacarpal, proximal, distal.
  return which ? (`${side}${name}${which}` as HumanBoneName) : undefined;
}

/**
 * Works out which node is which humanoid bone from the node names: VRM's
 * and Unity's own names, Mixamo's, 3ds Max Biped's, VRoid's, and the
 * common motion-capture ones. The spine is told by position: the joints
 * from the hips up to the head become spine, chest, upper chest and neck.
 */
export function guessHumanBones(nodes: readonly RigNode[]): Map<HumanBoneName, number> {
  const found = new Map<HumanBoneName, number>();
  const parsed = nodes.map((node) => parseName(node.name));
  // Shallower nodes first: of two nodes with a matching name the one nearer the root is the bone.
  const depth = (n: number): number => (nodes[n]!.parent < 0 ? 0 : 1 + depth(nodes[n]!.parent));
  const order = nodes.map((_, i) => i).sort((a, b) => depth(a) - depth(b) || a - b);
  const put = (bone: HumanBoneName | undefined, node: number): void => {
    if (bone && !found.has(bone)) found.set(bone, node);
  };
  for (const n of order) {
    const { side, base } = parsed[n]!;
    if (side) {
      put(LOWERED.get(`${side}${base}`) ?? limbBone(side, base), n);
    } else if (base === 'hips' || base === 'hip' || base === 'pelvis') {
      put('hips', n);
    } else if (base === 'head') {
      put('head', n);
    } else if (base === 'jaw') {
      put('jaw', n);
    }
  }
  // Rigs that name joints, not bones ('LeftShoulder' is the upper arm, above 'LeftElbow'): the
  // joint above the lower arm or leg is the upper one, whatever it is called.
  for (const side of ['left', 'right'] as const) {
    for (const limb of ['Arm', 'Leg'] as const) {
      const lower = found.get(`${side}Lower${limb}`);
      if (lower === undefined || found.has(`${side}Upper${limb}`)) continue;
      const above = nodes[lower]!.parent;
      if (above < 0 || above === found.get('hips')) continue;
      for (const [bone, node] of found) if (node === above) found.delete(bone);
      found.set(`${side}Upper${limb}`, above);
    }
  }
  const hips = found.get('hips');
  const head = found.get('head');
  if (hips !== undefined && head !== undefined) {
    // The joints between the hips and the head, bottom first.
    const chain: number[] = [];
    for (let n = nodes[head]!.parent; n >= 0 && n !== hips; n = nodes[n]!.parent) chain.unshift(n);
    const necks = chain.filter((n) => parsed[n]!.base.startsWith('neck'));
    const spine = chain.filter((n) => !necks.includes(n));
    put('neck', necks[0] ?? (spine.length > 3 ? spine.pop() : undefined)!);
    put('spine', spine[0]!);
    if (spine.length >= 3) {
      put('chest', spine[1]!);
      put('upperChest', spine[spine.length - 1]!);
    } else if (spine.length === 2) {
      put('chest', spine[1]!);
    }
    for (const bone of ['neck', 'spine', 'chest', 'upperChest'] as const) if (found.get(bone) === undefined) found.delete(bone);
  }
  return found;
}

/** The bones of a rig: what the file says, what the names say, and `options.bones` over both. */
export function resolveHumanBones(rig: Rig, options: RetargetOptions = {}, warnings: string[] = []): Map<HumanBoneName, number> {
  const bones = new Map(rig.humanBones ?? guessHumanBones(rig.nodes));
  for (const [bone, name] of Object.entries(options.bones ?? {})) {
    if (!(HUMAN_BONES as readonly string[]).includes(bone)) {
      warnings.push(`"${bone}" is not a humanoid bone; ignored`);
      continue;
    }
    if (name === null) {
      bones.delete(bone as HumanBoneName);
      continue;
    }
    const node = rig.nodes.findIndex((n) => n.name === name);
    if (node < 0) warnings.push(`the rig has no node named "${name}" (given for ${bone})`);
    else bones.set(bone as HumanBoneName, node);
  }
  return bones;
}

// ---- Retargeting --------------------------------------------------------------

/**
 * Turns one clip of a rig into normalized humanoid tracks.
 *
 * A bone's normalized rotation is its rotation away from the T-pose, in
 * axes that at rest line up with the avatar's (+X left, +Y up, +Z
 * forward). For a rig standing in a T-pose and facing +Z that is
 * `parentWorldRest * q * boneWorldRest^-1`, the recipe three-vrm's Mixamo
 * example uses. Three things are added for rigs that are not like that:
 * a turn of the whole rig when it faces another way or has another axis
 * up; for a rig that rests in another pose (arms down, elbows bent,
 * sitting), the rotations that bring it to the T-pose; and joints that
 * are not humanoid bones (twist joints, a root above the hips), whose
 * motion is counted into the bone below them.
 */
export function retarget(rig: Rig, clip: RigClip, bones: ReadonlyMap<HumanBoneName, number>, warnings: string[] = []): VrmAnimationData {
  const { nodes } = rig;
  const hips = bones.get('hips');
  if (hips === undefined) throw new Error('the rig has no hips bone that could be told from its node names; name the bones with the `bones` option');

  const world: Array<Mat4 | undefined> = [];
  const worldOf = (n: number): Mat4 => {
    let m = world[n];
    if (m) return m;
    const node = nodes[n]!;
    const local = compose(node.translation, node.rotation, node.scale);
    m = node.parent >= 0 ? multiply(worldOf(node.parent), local) : local;
    world[n] = m;
    return m;
  };
  const positionOf = (n: number): Vec3 => [worldOf(n)[12]!, worldOf(n)[13]!, worldOf(n)[14]!];
  const boneNode = (bone: HumanBoneName): number | undefined => bones.get(bone);
  const bonePosition = (...names: HumanBoneName[]): Vec3 | null => {
    for (const name of names) {
      const node = boneNode(name);
      if (node !== undefined) return positionOf(node);
    }
    return null;
  };

  // Which way the rig stands: its up, and its left, each the nearest world axis.
  let toAvatar: Quat = [0, 0, 0, 1];
  const top = bonePosition('head', 'neck', 'upperChest', 'chest', 'spine');
  const left = bonePosition('leftUpperLeg', 'leftUpperArm', 'leftShoulder');
  const right = bonePosition('rightUpperLeg', 'rightUpperArm', 'rightShoulder');
  const upVector = top && normalize(subtract(top, positionOf(hips)));
  const leftVector = left && right && normalize(subtract(left, right));
  if (upVector && leftVector) {
    const up = nearestAxis(upVector);
    const l = nearestAxis(leftVector, up.findIndex((v) => v !== 0));
    const forward: Vec3 = [l[1] * up[2] - l[2] * up[1], l[2] * up[0] - l[0] * up[2], l[0] * up[1] - l[1] * up[0]];
    // The matrix whose rows are the rig's left, up and forward takes rig axes to the avatar's.
    toAvatar = rotationOf([l[0], up[0], forward[0], 0, l[1], up[1], forward[1], 0, l[2], up[2], forward[2], 0, 0, 0, 0, 1]);
    if (Math.abs(toAvatar[3]) < 0.9999) warnings.push('the rig does not stand with +Y up and facing +Z; it is turned so that it does');
  } else {
    warnings.push('which way the rig faces could not be told (no legs or shoulders found); taken to face +Z with +Y up');
  }
  const fromAvatar = conjugate(toAvatar);

  // Rest poses away from the T-pose. A bone's fix is the turn from where it should point at
  // rest to where it does. One within its limit is left as it is, which keeps three-vrm's
  // result for rigs that rest in a T-pose; past the limit the rig is taken to rest in some
  // other pose (arms down, elbows bent, sitting, the first frame of the motion) and the
  // difference is taken out. Bones without a direction of their own (hands, feet, shoulders,
  // the head) follow the bone they hang from.
  const restFix = new Map<HumanBoneName, Quat>();
  const fixOf = (bone: HumanBoneName, child: HumanBoneName, ideal: Vec3, limit: number): boolean => {
    const a = boneNode(bone);
    const b = boneNode(child);
    const pointing = a !== undefined && b !== undefined ? normalize(subtract(positionOf(b), positionOf(a))) : null;
    const wanted = rotate(fromAvatar, ideal);
    const off = pointing !== null && dot(pointing, wanted) < Math.cos((limit * Math.PI) / 180);
    restFix.set(bone, off ? shortestArc(wanted, pointing) : [0, 0, 0, 1]);
    return off;
  };
  let bent = false;
  const trunk = (['hips', 'spine', 'chest', 'upperChest', 'neck', 'head'] as const).filter((bone) => bones.has(bone));
  for (let i = 0; i + 1 < trunk.length; i++) if (fixOf(trunk[i]!, trunk[i + 1]!, [0, 1, 0], 30)) bent = true;
  for (const side of ['left', 'right'] as const) {
    if (fixOf(`${side}UpperLeg`, `${side}LowerLeg`, [0, -1, 0], 15)) bent = true;
    if (fixOf(`${side}LowerLeg`, `${side}Foot`, [0, -1, 0], 15)) bent = true;
    const outward: Vec3 = [side === 'left' ? 1 : -1, 0, 0];
    const upper = fixOf(`${side}UpperArm`, `${side}LowerArm`, outward, 10);
    const lower = fixOf(`${side}LowerArm`, `${side}Hand`, outward, 10);
    if (upper || lower) warnings.push(`the rig rests with its ${side} arm away from the T-pose; the difference is taken out`);
  }
  if (bent) warnings.push('the rig does not rest standing upright; the difference from a standing pose is taken out');
  const fixFor = (bone: HumanBoneName | null): Quat => (bone === null ? [0, 0, 0, 1] : (restFix.get(bone) ?? fixFor(HUMAN_BONE_PARENTS[bone])));

  // The rest height of the hips above the floor, which hips motion is scaled by. A rig whose
  // root sits at the origin (most motion-capture files) has its floor under its feet instead.
  const height = (n: number): number => rotate(toAvatar, positionOf(n))[1];
  const hipsHeight = height(hips);
  let floor = Infinity;
  const isUnder = (n: number, ancestor: number): boolean => n >= 0 && (n === ancestor || isUnder(nodes[n]!.parent, ancestor));
  for (const leg of ['leftUpperLeg', 'rightUpperLeg'] as const) {
    const node = boneNode(leg);
    if (node === undefined) continue;
    nodes.forEach((_, n) => {
      if (isUnder(n, node)) floor = Math.min(floor, height(n));
    });
  }
  const legLength = Number.isFinite(floor) ? hipsHeight - floor : 0;
  const standsOnOrigin = !(legLength > 0) || Math.abs(floor) < legLength * 0.15;
  let restHipsY = standsOnOrigin ? hipsHeight : legLength;
  // A rig that rests with its legs bent (sitting, mid-stride) is not at its standing height:
  // that is the length of a leg laid straight, from the hips to under the foot.
  let straight = 0;
  for (const side of ['left', 'right'] as const) {
    const upper = boneNode(`${side}UpperLeg`);
    const lower = boneNode(`${side}LowerLeg`);
    const foot = boneNode(`${side}Foot`);
    if (upper === undefined || lower === undefined || foot === undefined) continue;
    if (restFix.get(`${side}UpperLeg`)![3] === 1 && restFix.get(`${side}LowerLeg`)![3] === 1) continue;
    const length = (a: number, b: number): number => Math.hypot(...subtract(positionOf(a), positionOf(b)));
    let sole = 0;
    nodes.forEach((_, n) => {
      if (isUnder(n, foot)) sole = Math.max(sole, height(foot) - height(n));
    });
    straight = Math.max(straight, Math.max(0, hipsHeight - height(upper)) + length(upper, lower) + length(lower, foot) + sole);
  }
  if (straight > 0) restHipsY = straight;
  if (!(restHipsY > 0)) warnings.push('the height of the rig could not be told; hips motion is not scaled to the avatar');

  const result: VrmAnimationData = { name: clip.name, duration: 0, restHipsY: restHipsY > 0 ? restHipsY : 0, tracks: [] };
  const nodeBones = new Map<number, HumanBoneName>();
  for (const [bone, node] of bones) if (!nodeBones.has(node)) nodeBones.set(node, bone);

  /** The nodes from just below `top` (-1: from the root) down to `node`, or null when `top` is not above it. */
  const chainBelow = (top: number, node: number): number[] | null => {
    const chain: number[] = [];
    for (let n = node; n !== top; n = nodes[n]!.parent) {
      if (n < 0) return null;
      chain.unshift(n);
    }
    return chain;
  };
  const end = (times: Float32Array): void => {
    if (times.length > 0) result.duration = Math.max(result.duration, times[times.length - 1]!);
  };

  const folded = new Set<number>();
  for (const bone of HUMAN_BONES) {
    const node = bones.get(bone);
    if (node === undefined || nodeBones.get(node) !== bone) continue;
    let parentBone = HUMAN_BONE_PARENTS[bone];
    while (parentBone !== null && !bones.has(parentBone)) parentBone = HUMAN_BONE_PARENTS[parentBone];
    // The joints from the parent bone down to this one. Those between the two (twist and
    // helper joints, or for the hips a root that carries the whole character) are not humanoid
    // bones; what they turn is counted into this bone.
    const chain = chainBelow(parentBone === null ? -1 : bones.get(parentBone)!, node) ?? [node];
    const moving = chain.filter((n) => clip.rotations.has(n));
    if (moving.length === 0) continue;
    for (const n of moving) folded.add(n);
    // In the normalized frame: (the parent bone's fix)^-1 * the rest of what is above * the turns
    // of the chain * (this bone's rest)^-1 * its fix, all of it turned to the avatar's axes.
    const before = qmul(toAvatar, conjugate(fixFor(parentBone)));
    const after = qmul(qmul(conjugate(rotationOf(worldOf(node))), fixFor(bone)), fromAvatar);
    const restAbove = (n: number): Quat => (nodes[n]!.parent >= 0 ? rotationOf(worldOf(nodes[n]!.parent)) : [0, 0, 0, 1]);
    if (moving.length === 1 && moving[0] === node) {
      // Only the bone itself moves: its keys as they are, whatever their interpolation.
      const track = clip.rotations.get(node)!;
      const lead = qmul(before, restAbove(node));
      const out = new Float32Array(track.values.length);
      for (let i = 0; i + 3 < out.length; i += 4) out.set(qmul(qmul(lead, track.values.subarray(i, i + 4)), after), i);
      result.tracks.push({ kind: 'rotation', bone, interpolation: track.interpolation, times: track.times, values: out });
      end(track.times);
      continue;
    }
    const times = keyTimes(moving.map((n) => clip.rotations.get(n)!));
    const lead = qmul(before, restAbove(chain[0]!));
    const out = new Float32Array(times.length * 4);
    let previous: Quat | null = null;
    times.forEach((t, k) => {
      let q = lead;
      for (const n of chain) {
        const track = clip.rotations.get(n);
        q = qmul(q, track ? sampleTrack(track, t, 4) : nodes[n]!.rotation);
      }
      q = qmul(q, after);
      if (previous && q[0] * previous[0] + q[1] * previous[1] + q[2] * previous[2] + q[3] * previous[3] < 0) q = [-q[0], -q[1], -q[2], -q[3]];
      previous = q;
      out.set(q, k * 4);
    });
    result.tracks.push({ kind: 'rotation', bone, interpolation: 'LINEAR', times, values: out });
    end(times);
  }
  let ignored = 0;
  for (const node of clip.rotations.keys()) if (!folded.has(node)) ignored++;

  const hipsTrack = clip.translations.get(hips);
  const aboveHips = chainBelow(-1, hips)!.slice(0, -1);
  const movers = aboveHips.filter((n) => clip.rotations.has(n) || clip.translations.has(n));
  if (movers.length > 0) {
    // A root above the hips moves or turns: where the hips are in the world, key by key.
    const tracks = movers.flatMap((n) => [clip.rotations.get(n), clip.translations.get(n)]);
    const times = keyTimes([...tracks, hipsTrack].filter((track): track is RigTrack => track !== undefined));
    const out = new Float32Array(times.length * 3);
    times.forEach((t, k) => {
      let m = compose([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
      for (const n of aboveHips) {
        const rotation = clip.rotations.get(n);
        const translation = clip.translations.get(n);
        m = multiply(m, compose(translation ? sampleTrack(translation, t, 3) : nodes[n]!.translation, rotation ? sampleTrack(rotation, t, 4) : nodes[n]!.rotation, nodes[n]!.scale));
      }
      const [x, y, z] = (hipsTrack ? sampleTrack(hipsTrack, t, 3) : nodes[hips]!.translation) as [number, number, number];
      out.set(rotate(toAvatar, [m[0]! * x + m[4]! * y + m[8]! * z + m[12]!, m[1]! * x + m[5]! * y + m[9]! * z + m[13]!, m[2]! * x + m[6]! * y + m[10]! * z + m[14]!]), k * 3);
    });
    result.tracks.push({ kind: 'hipsPosition', interpolation: 'LINEAR', times, values: out });
    end(times);
  } else if (hipsTrack) {
    const parent = nodes[hips]!.parent;
    const m = parent >= 0 ? worldOf(parent) : compose([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
    const { values } = hipsTrack;
    const out = new Float32Array(values.length);
    const cubic = hipsTrack.interpolation === 'CUBICSPLINE';
    for (let i = 0; i + 2 < values.length; i += 3) {
      const x = values[i]!, y = values[i + 1]!, z = values[i + 2]!;
      // A cubic spline's tangents (the first and last of each three) are directions: turned and scaled, not moved.
      const w = cubic && (i / 3) % 3 !== 1 ? 0 : 1;
      out.set(rotate(toAvatar, [m[0]! * x + m[4]! * y + m[8]! * z + m[12]! * w, m[1]! * x + m[5]! * y + m[9]! * z + m[13]! * w, m[2]! * x + m[6]! * y + m[10]! * z + m[14]! * w]), i);
    }
    result.tracks.push({ kind: 'hipsPosition', interpolation: hipsTrack.interpolation, times: hipsTrack.times, values: out });
    end(hipsTrack.times);
  }
  if (result.tracks.length === 0) warnings.push('none of the animated nodes is a humanoid bone: nothing will move');
  else if (ignored > 0) warnings.push(`${ignored} animated node${ignored === 1 ? ' is' : 's are'} not humanoid bones and left out`);
  return result;
}
