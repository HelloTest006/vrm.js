// Animations from binary FBX files (what Mixamo, Blender, Maya and motion
// libraries export): the skeleton with its rest pose, and each take's
// rotation and position curves, sampled into tracks. Meshes, materials and
// the rest of the format are passed over.
import { LoaderError } from './glb.ts';
import type { Rig, RigClip, RigNode } from './retarget.ts';

const MAGIC = 'Kaydara FBX Binary  \0';
/** FBX's clock: this many ticks to the second. */
const TICKS = 46186158000;

export function isFbxBinary(bytes: Uint8Array): boolean {
  if (bytes.length < 27) return false;
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC.charCodeAt(i)) return false;
  return true;
}

export function isFbxAscii(bytes: Uint8Array): boolean {
  return new TextDecoder().decode(bytes.subarray(0, 64)).trimStart().startsWith('; FBX');
}

/** An array property, left packed until it is wanted (most are mesh data nobody here reads). */
interface PackedArray {
  type: string;
  count: number;
  compressed: boolean;
  bytes: Uint8Array;
}

type Property = number | string | boolean | Uint8Array | PackedArray;

interface FbxNode {
  name: string;
  props: Property[];
  children: FbxNode[];
}

function parseTree(bytes: Uint8Array): FbxNode[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(23, true);
  const wide = version >= 7500;
  const text = new TextDecoder();
  let at = 27;
  const word = (): number => {
    const value = wide ? Number(view.getBigUint64(at, true)) : view.getUint32(at, true);
    at += wide ? 8 : 4;
    return value;
  };
  const property = (): Property => {
    const type = String.fromCharCode(view.getUint8(at++));
    switch (type) {
      case 'Y': at += 2; return view.getInt16(at - 2, true);
      case 'C': at += 1; return view.getUint8(at - 1) !== 0;
      case 'I': at += 4; return view.getInt32(at - 4, true);
      case 'F': at += 4; return view.getFloat32(at - 4, true);
      case 'D': at += 8; return view.getFloat64(at - 8, true);
      case 'L': at += 8; return Number(view.getBigInt64(at - 8, true));
      case 'S':
      case 'R': {
        const length = view.getUint32(at, true);
        at += 4 + length;
        const data = bytes.subarray(at - length, at);
        return type === 'S' ? text.decode(data) : data;
      }
      case 'f': case 'd': case 'l': case 'i': case 'b': {
        const count = view.getUint32(at, true);
        const compressed = view.getUint32(at + 4, true) === 1;
        const length = view.getUint32(at + 8, true);
        at += 12 + length;
        return { type, count, compressed, bytes: bytes.subarray(at - length, at) };
      }
      default:
        throw new LoaderError(`FBX: unknown property type "${type}"`);
    }
  };
  const node = (): FbxNode | null => {
    const end = word();
    const count = word();
    word(); // the length of the property list
    const nameLength = view.getUint8(at++);
    const name = text.decode(bytes.subarray(at, at + nameLength));
    at += nameLength;
    if (end === 0) return null; // the empty record that closes a list
    if (end > bytes.length) throw new LoaderError('FBX: a record runs past the end of the file');
    const props: Property[] = [];
    for (let i = 0; i < count; i++) props.push(property());
    const children: FbxNode[] = [];
    while (at < end) {
      const child = node();
      if (child) children.push(child);
    }
    at = end;
    return { name, props, children };
  };
  const top: FbxNode[] = [];
  try {
    while (at + (wide ? 25 : 13) <= bytes.length) {
      const record = node();
      if (!record) break;
      top.push(record);
    }
  } catch (error) {
    if (error instanceof RangeError) throw new LoaderError('FBX: the file is cut short or damaged');
    throw error;
  }
  return top;
}

const isPacked = (value: unknown): value is PackedArray => typeof value === 'object' && value !== null && 'count' in value;

async function unpack(array: PackedArray): Promise<Float64Array> {
  let data = array.bytes;
  if (array.compressed) {
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'));
    data = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = new Float64Array(array.count);
  for (let i = 0; i < array.count; i++) {
    if (array.type === 'f') out[i] = view.getFloat32(i * 4, true);
    else if (array.type === 'd') out[i] = view.getFloat64(i * 8, true);
    else if (array.type === 'l') out[i] = Number(view.getBigInt64(i * 8, true));
    else if (array.type === 'i') out[i] = view.getInt32(i * 4, true);
    else out[i] = view.getUint8(i);
  }
  return out;
}

type Quat = [number, number, number, number];

function qmul(a: Quat, b: Quat): Quat {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}
const conjugate = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];
function qrotate(q: Quat, v: readonly number[]): number[] {
  const r = qmul(qmul(q, [v[0]!, v[1]!, v[2]!, 0]), conjugate(q));
  return [r[0], r[1], r[2]];
}

/** FBX rotation orders by number: the axes in the order they are applied. */
const ORDERS = ['XYZ', 'XZY', 'YZX', 'YXZ', 'ZXY', 'ZYX'];

/** Euler angles in degrees to a quaternion; the first axis of `order` is applied first. */
function eulerToQuat(x: number, y: number, z: number, order = 'XYZ'): Quat {
  const angles = { X: x, Y: y, Z: z };
  let q: Quat = [0, 0, 0, 1];
  for (const axis of order) {
    const half = (angles[axis as 'X'] * Math.PI) / 360;
    const r: Quat = [0, 0, 0, Math.cos(half)];
    r['XYZ'.indexOf(axis)] = Math.sin(half);
    q = qmul(r, q);
  }
  return q;
}

interface Model {
  name: string;
  parent: number;
  translation: number[];
  rotation: number[];
  scale: number[];
  pre: Quat;
  postInverse: Quat;
  order: string;
  /**
   * What the pivots add. FBX places a node with
   *   T * Roff * Rp * Rpre * R * Rpost^-1 * Rp^-1 * Soff * Sp * S * Sp^-1
   * which is a rotation and scale about a point other than the node's origin. As
   * translation, rotation, scale that is the same rotation and scale, with the
   * translation `T + offset + rotation * turned`: `offset` = Roff + Rp, and
   * `turned` = Soff + Sp - Rp - S * Sp. Both are zero for almost every bone.
   */
  offset: number[];
  turned: number[] | null;
}

interface Curve {
  times: Float64Array;
  values: Float64Array;
}

/** Reads the skeleton and the animation takes of a binary FBX file. */
export async function parseFbx(bytes: Uint8Array, warnings: string[] = []): Promise<Rig> {
  if (!isFbxBinary(bytes)) throw new LoaderError(isFbxAscii(bytes) ? 'text FBX files are not supported: export the file as binary FBX' : 'not an FBX file');
  const top = parseTree(bytes);
  const objects = top.find((n) => n.name === 'Objects')?.children ?? [];
  const connections = top.find((n) => n.name === 'Connections')?.children ?? [];

  const properties = (node: FbxNode): Map<string, Property[]> => {
    const map = new Map<string, Property[]>();
    for (const p of node.children.find((c) => c.name === 'Properties70')?.children ?? []) {
      if (p.name === 'P' && typeof p.props[0] === 'string') map.set(p.props[0], p.props.slice(4));
    }
    return map;
  };
  const vector = (values: Property[] | undefined, fallback: number[]): number[] =>
    values && values.length >= 3 && values.slice(0, 3).every((v) => typeof v === 'number') ? (values.slice(0, 3) as number[]) : fallback;
  const nameOf = (node: FbxNode): string => (typeof node.props[1] === 'string' ? node.props[1].split('\0')[0]! : '');

  // The models (bones and everything else that has a place in the scene).
  const models = new Map<number, Model>();
  const order: number[] = [];
  for (const object of objects) {
    if (object.name !== 'Model' || typeof object.props[0] !== 'number') continue;
    const p = properties(object);
    const zero = [0, 0, 0];
    const pre = vector(p.get('PreRotation'), zero);
    const post = vector(p.get('PostRotation'), zero);
    const rotationOrder = ORDERS[(p.get('RotationOrder')?.[0] as number | undefined) ?? 0];
    if (!rotationOrder) warnings.push(`FBX: "${nameOf(object)}" uses a rotation order that is not supported; read as XYZ`);
    const scale = vector(p.get('Lcl Scaling'), [1, 1, 1]);
    const rotationOffset = vector(p.get('RotationOffset'), zero);
    const rotationPivot = vector(p.get('RotationPivot'), zero);
    const scalingOffset = vector(p.get('ScalingOffset'), zero);
    const scalingPivot = vector(p.get('ScalingPivot'), zero);
    const turned = [0, 1, 2].map((i) => scalingOffset[i]! + scalingPivot[i]! - rotationPivot[i]! - scale[i]! * scalingPivot[i]!);
    const postQ = eulerToQuat(post[0]!, post[1]!, post[2]!);
    models.set(object.props[0], {
      name: nameOf(object),
      parent: -1,
      translation: vector(p.get('Lcl Translation'), zero),
      rotation: vector(p.get('Lcl Rotation'), zero),
      scale,
      pre: eulerToQuat(pre[0]!, pre[1]!, pre[2]!),
      postInverse: conjugate(postQ),
      order: rotationOrder ?? 'XYZ',
      offset: [0, 1, 2].map((i) => rotationOffset[i]! + rotationPivot[i]!),
      turned: turned.some((v) => Math.abs(v) > 1e-9) ? turned : null,
    });
    order.push(object.props[0]);
  }
  const indexOf = new Map(order.map((id, i) => [id, i]));
  const modelAt = (index: number): Model => models.get(order[index]!)!;

  // Who belongs to whom.
  const children = new Map<number, Array<{ id: number; property: string }>>();
  for (const c of connections) {
    const [kind, child, parent, property] = c.props;
    if (typeof child !== 'number' || typeof parent !== 'number') continue;
    if (kind === 'OO' && models.has(child) && models.has(parent)) models.get(child)!.parent = indexOf.get(parent)!;
    let list = children.get(parent);
    if (!list) children.set(parent, (list = []));
    list.push({ id: child, property: typeof property === 'string' ? property : '' });
  }
  const byId = new Map<number, FbxNode>();
  for (const object of objects) if (typeof object.props[0] === 'number') byId.set(object.props[0], object);

  const local = (model: Model, x: number, y: number, z: number): Quat => qmul(qmul(model.pre, eulerToQuat(x, y, z, model.order)), model.postInverse);
  /** The translation of a node whose own translation is `t` and whose rotation is `q`, pivots counted. */
  const placed = (model: Model, t: readonly number[], q: Quat): number[] => {
    const turned = model.turned ? qrotate(q, model.turned) : [0, 0, 0];
    return [0, 1, 2].map((i) => t[i]! + model.offset[i]! + turned[i]!);
  };
  const lclRotations = order.map((_, i) => {
    const m = modelAt(i);
    return local(m, m.rotation[0]!, m.rotation[1]!, m.rotation[2]!);
  });

  const nodes: RigNode[] = order.map((_, i) => {
    const m = modelAt(i);
    return { name: m.name, parent: m.parent, translation: placed(m, m.translation, lclRotations[i]!), rotation: lclRotations[i]!, scale: m.scale };
  });

  // The takes: stack -> layers -> curve nodes (one per animated property) -> curves (one per axis).
  const curves = new Map<number, Curve>();
  const curveOf = async (id: number): Promise<Curve | null> => {
    const cached = curves.get(id);
    if (cached) return cached;
    const node = byId.get(id);
    const times = node?.children.find((c) => c.name === 'KeyTime')?.props[0];
    const values = node?.children.find((c) => c.name === 'KeyValueFloat')?.props[0];
    if (!isPacked(times) || !isPacked(values)) return null;
    const curve = { times: await unpack(times), values: await unpack(values) };
    if (curve.times.length === 0 || curve.times.length !== curve.values.length) return null;
    curves.set(id, curve);
    return curve;
  };
  /** The curve's value at a time: straight lines between keys, held outside them. */
  const sample = (curve: Curve, t: number): number => {
    const { times, values } = curve;
    if (t <= times[0]!) return values[0]!;
    const last = times.length - 1;
    if (t >= times[last]!) return values[last]!;
    let lo = 0;
    let hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (times[mid]! <= t) lo = mid;
      else hi = mid;
    }
    return values[lo]! + ((values[hi]! - values[lo]!) * (t - times[lo]!)) / (times[hi]! - times[lo]!);
  };

  /** One animated property: three curves, and what the axes without one stay at. */
  interface Animated {
    curves: Array<Curve | null>;
    defaults: number[];
  }
  const clips: RigClip[] = [];
  for (const stack of objects) {
    if (stack.name !== 'AnimationStack' || typeof stack.props[0] !== 'number') continue;
    const clip: RigClip = { name: nameOf(stack) || `animation${clips.length}`, rotations: new Map(), translations: new Map() };
    const animated = new Map<number, { rotation?: Animated; translation?: Animated }>();
    let start = Infinity;
    for (const layer of children.get(stack.props[0]) ?? []) {
      if (byId.get(layer.id)?.name !== 'AnimationLayer') continue;
      for (const { id: curveNodeId } of children.get(layer.id) ?? []) {
        const curveNode = byId.get(curveNodeId);
        if (curveNode?.name !== 'AnimationCurveNode') continue;
        // The curve node is listed as a child of the model property it drives.
        let target: { model: number; property: string } | null = null;
        for (const id of order) {
          const link = children.get(id)?.find((c) => c.id === curveNodeId);
          if (link) target = { model: indexOf.get(id)!, property: link.property };
        }
        if (!target || (target.property !== 'Lcl Rotation' && target.property !== 'Lcl Translation')) continue;
        const rotation = target.property === 'Lcl Rotation';
        const model = modelAt(target.model);
        const p = properties(curveNode);
        const rest = rotation ? model.rotation : model.translation;
        const defaults = ['d|X', 'd|Y', 'd|Z'].map((key, i) => (typeof p.get(key)?.[0] === 'number' ? (p.get(key)![0] as number) : rest[i]!));
        const axes: Array<Curve | null> = [null, null, null];
        for (const link of children.get(curveNodeId) ?? []) {
          const axis = ['d|X', 'd|Y', 'd|Z'].indexOf(link.property);
          if (axis < 0) continue;
          axes[axis] = await curveOf(link.id);
          if (axes[axis]) start = Math.min(start, axes[axis]!.times[0]!);
        }
        if (!axes.some(Boolean)) continue;
        let entry = animated.get(target.model);
        if (!entry) animated.set(target.model, (entry = {}));
        entry[rotation ? 'rotation' : 'translation'] = { curves: axes, defaults };
      }
    }
    // Keys wherever any of the curves has one.
    const ticksOf = (...items: Array<Animated | undefined>): number[] => {
      const all = new Set<number>();
      for (const item of items) for (const curve of item?.curves ?? []) curve?.times.forEach((t) => all.add(t));
      return [...all].sort((a, b) => a - b);
    };
    const valueAt = (item: Animated | undefined, t: number, rest: number[]): [number, number, number] =>
      (item ? item.curves.map((curve, i) => (curve ? sample(curve, t) : item.defaults[i]!)) : rest) as [number, number, number];
    for (const [index, item] of animated) {
      const model = modelAt(index);
      const rotationAt = (t: number): Quat => {
        const [x, y, z] = valueAt(item.rotation, t, model.rotation);
        return local(model, x, y, z);
      };
      if (item.rotation) {
        const ticks = ticksOf(item.rotation);
        const values = new Float32Array(ticks.length * 4);
        let previous: Quat | null = null;
        ticks.forEach((t, k) => {
          let q = rotationAt(t);
          if (previous && q[0] * previous[0] + q[1] * previous[1] + q[2] * previous[2] + q[3] * previous[3] < 0) q = [-q[0], -q[1], -q[2], -q[3]];
          previous = q;
          values.set(q, k * 4);
        });
        clip.rotations.set(index, { times: Float32Array.from(ticks, (t) => (t - start) / TICKS), values, interpolation: 'LINEAR' });
      }
      // A node that turns about a pivot moves as it turns.
      const moved = model.turned ? ticksOf(item.translation, item.rotation) : ticksOf(item.translation);
      if (moved.length > 0) {
        const values = new Float32Array(moved.length * 3);
        moved.forEach((t, k) => values.set(placed(model, valueAt(item.translation, t, model.translation), rotationAt(t)), k * 3));
        clip.translations.set(index, { times: Float32Array.from(moved, (t) => (t - start) / TICKS), values, interpolation: 'LINEAR' });
      }
    }
    if (clip.rotations.size + clip.translations.size > 0) clips.push(clip);
  }
  return { nodes, clips };
}
