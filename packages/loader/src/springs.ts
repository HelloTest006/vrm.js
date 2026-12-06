import type { Gltf } from './gltf.ts';

export type ColliderShapeName = 'sphere' | 'capsule' | 'plane';

export interface SpringCollider {
  node: number;
  shape: ColliderShapeName;
  offset: [number, number, number];
  /** Sphere and capsule. */
  radius: number;
  /** Capsule tail in node space; plane normal for planes. */
  tail: [number, number, number];
  /** Sphere and capsule (extended colliders): keep joints inside. */
  inside: boolean;
}

export interface SpringJoint {
  node: number;
  hitRadius: number;
  stiffness: number;
  gravityPower: number;
  gravityDir: [number, number, number];
  dragForce: number;
}

export interface Spring {
  name: string;
  joints: SpringJoint[];
  /** Indices into `colliderGroups`. */
  colliderGroups: number[];
  /** Node index, or -1 for world space. */
  center: number;
  /**
   * VRM 0.x: the last joint is simulated too, with a virtual tail this far
   * along its own bone direction (0.07). Absent for VRM 1.0.
   */
  tailLength?: number;
}

export interface SpringBoneInfo {
  specVersion: string;
  colliders: SpringCollider[];
  /** Each group lists indices into `colliders`. */
  colliderGroups: Array<{ name: string; colliders: number[] }>;
  springs: Spring[];
}

type Vec3 = [number, number, number];

interface SchemaShape {
  sphere?: { offset?: number[]; radius?: number; inside?: boolean };
  capsule?: { offset?: number[]; radius?: number; tail?: number[]; inside?: boolean };
  plane?: { offset?: number[]; normal?: number[] };
}

interface SchemaSpringBone {
  specVersion?: string;
  colliders?: Array<{
    node?: number;
    shape?: SchemaShape;
    extensions?: { VRMC_springBone_extended_collider?: { specVersion?: string; shape?: SchemaShape } };
  }>;
  colliderGroups?: Array<{ name?: string; colliders?: number[] }>;
  springs?: Array<{
    name?: string;
    joints?: Array<{
      node?: number;
      hitRadius?: number;
      stiffness?: number;
      gravityPower?: number;
      gravityDir?: number[];
      dragForce?: number;
    }>;
    colliderGroups?: number[];
    center?: number;
  }>;
}

const vec3 = (value: number[] | undefined, fallback: Vec3): Vec3 =>
  value && value.length >= 3 && value.slice(0, 3).every(Number.isFinite) ? [value[0]!, value[1]!, value[2]!] : fallback;

const num = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

function shapeOf(node: number, shape: SchemaShape | undefined, extended: boolean): SpringCollider | null {
  if (shape?.sphere) {
    const s = shape.sphere;
    return {
      node,
      shape: 'sphere',
      offset: vec3(s.offset, [0, 0, 0]),
      radius: num(s.radius, 0),
      tail: [0, 0, 0],
      inside: extended && s.inside === true,
    };
  }
  if (shape?.capsule) {
    const c = shape.capsule;
    return {
      node,
      shape: 'capsule',
      offset: vec3(c.offset, [0, 0, 0]),
      radius: num(c.radius, 0),
      tail: vec3(c.tail, [0, 0, 0]),
      inside: extended && c.inside === true,
    };
  }
  if (extended && shape?.plane) {
    const p = shape.plane;
    return { node, shape: 'plane', offset: vec3(p.offset, [0, 0, 0]), radius: 0, tail: vec3(p.normal, [0, 0, 1]), inside: false };
  }
  return null;
}

/**
 * Reads VRMC_springBone 1.0 (and VRMC_springBone_extended_collider shapes).
 * Invalid references are dropped with a warning, as three-vrm does, so one
 * bad entry does not stop the model from loading. Defaults follow the
 * schema (dragForce 0.5; three-vrm's runtime fallback is 0.4).
 */
export function readSpringBone(gltf: Gltf, warnings: string[]): SpringBoneInfo | null {
  const ext = gltf.extensions?.VRMC_springBone as SchemaSpringBone | undefined;
  if (!ext) return null;
  const specVersion = String(ext.specVersion ?? '');
  if (specVersion !== '1.0' && specVersion !== '1.0-beta') {
    warnings.push(`VRMC_springBone: unsupported specVersion "${specVersion}"; spring bones ignored`);
    return null;
  }
  const nodeCount = gltf.nodes?.length ?? 0;
  const validNode = (n: number | undefined): n is number => Number.isInteger(n) && n! >= 0 && n! < nodeCount;

  // Collider indices shift when invalid ones are dropped; keep a map.
  const colliders: SpringCollider[] = [];
  const colliderIndex = new Map<number, number>();
  (ext.colliders ?? []).forEach((source, i) => {
    if (!validNode(source.node)) {
      warnings.push(`VRMC_springBone: collider ${i} references a missing node; skipped`);
      return;
    }
    const extended = source.extensions?.VRMC_springBone_extended_collider;
    let collider: SpringCollider | null = null;
    if (extended?.specVersion === '1.0') collider = shapeOf(source.node, extended.shape, true);
    collider ??= shapeOf(source.node, source.shape, false);
    if (!collider) {
      warnings.push(`VRMC_springBone: collider ${i} has no valid shape; skipped`);
      return;
    }
    colliderIndex.set(i, colliders.length);
    colliders.push(collider);
  });

  const colliderGroups = (ext.colliderGroups ?? []).map((group, i) => ({
    name: String(group.name ?? `group${i}`),
    colliders: (group.colliders ?? []).flatMap((c) => {
      const index = colliderIndex.get(c);
      if (index === undefined) warnings.push(`VRMC_springBone: collider group ${i} references missing collider ${c}`);
      return index === undefined ? [] : [index];
    }),
  }));

  const springs: Spring[] = [];
  (ext.springs ?? []).forEach((source, i) => {
    const joints: SpringJoint[] = [];
    for (const joint of source.joints ?? []) {
      if (!validNode(joint.node)) {
        warnings.push(`VRMC_springBone: spring ${i} has a joint with a missing node; the chain stops there`);
        break;
      }
      joints.push({
        node: joint.node,
        hitRadius: num(joint.hitRadius, 0),
        stiffness: num(joint.stiffness, 1),
        gravityPower: num(joint.gravityPower, 0),
        gravityDir: vec3(joint.gravityDir, [0, -1, 0]),
        dragForce: num(joint.dragForce, 0.5),
      });
    }
    if (joints.length < 2) {
      warnings.push(`VRMC_springBone: spring ${i} has fewer than two joints; skipped`);
      return;
    }
    const groups = (source.colliderGroups ?? []).filter((g) => {
      const ok = Number.isInteger(g) && g >= 0 && g < colliderGroups.length;
      if (!ok) warnings.push(`VRMC_springBone: spring ${i} references missing collider group ${g}`);
      return ok;
    });
    const center = source.center;
    if (center !== undefined && !validNode(center)) warnings.push(`VRMC_springBone: spring ${i} has an invalid center; using world space`);
    springs.push({ name: String(source.name ?? `spring${i}`), joints, colliderGroups: groups, center: validNode(center) ? center : -1 });
  });

  return { specVersion, colliders, colliderGroups, springs };
}
