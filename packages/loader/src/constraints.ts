import type { Gltf } from './gltf.ts';

export type NodeConstraintType = 'roll' | 'aim' | 'rotation';
export type RollAxis = 'X' | 'Y' | 'Z';
export type AimAxis = 'PositiveX' | 'NegativeX' | 'PositiveY' | 'NegativeY' | 'PositiveZ' | 'NegativeZ';

export interface NodeConstraint {
  type: NodeConstraintType;
  /** The node the constraint drives. */
  destination: number;
  source: number;
  /** Roll: 0-2 for X, Y, Z. Aim: 0-5 for +X, -X, +Y, -Y, +Z, -Z. 0 for rotation. */
  axis: number;
  weight: number;
}

const ROLL_AXES: readonly string[] = ['X', 'Y', 'Z'];
const AIM_AXES: readonly string[] = ['PositiveX', 'NegativeX', 'PositiveY', 'NegativeY', 'PositiveZ', 'NegativeZ'];
const SPEC_VERSIONS = new Set(['1.0', '1.0-beta']);

interface ConstraintSource {
  source?: number;
  weight?: number;
  rollAxis?: string;
  aimAxis?: string;
}

interface VrmcNodeConstraint {
  specVersion?: string;
  constraint?: { roll?: ConstraintSource; aim?: ConstraintSource; rotation?: ConstraintSource };
}

/**
 * Reads VRMC_node_constraint 1.0 from every node, in node order (the order
 * three-vrm adds them in, which decides the update order among independent
 * constraints).
 */
export function readNodeConstraints(gltf: Gltf, warnings: string[] = []): NodeConstraint[] {
  if (!gltf.extensionsUsed?.includes('VRMC_node_constraint')) return [];
  const nodes = gltf.nodes ?? [];
  const constraints: NodeConstraint[] = [];
  nodes.forEach((node, destination) => {
    const ext = node.extensions?.VRMC_node_constraint as VrmcNodeConstraint | undefined;
    if (!ext) return;
    if (!SPEC_VERSIONS.has(String(ext.specVersion))) {
      warnings.push(`node ${destination}: unknown VRMC_node_constraint specVersion "${ext.specVersion}"; ignored`);
      return;
    }
    const c = ext.constraint ?? {};
    const [type, def] = c.roll ? (['roll', c.roll] as const) : c.aim ? (['aim', c.aim] as const) : c.rotation ? (['rotation', c.rotation] as const) : [null, null];
    if (!type) return;
    const source = def.source ?? -1;
    if (source < 0 || source >= nodes.length || source === destination) {
      warnings.push(`node ${destination}: ${type} constraint has an invalid source; ignored`);
      return;
    }
    let axis = 0;
    if (type === 'roll') axis = Math.max(0, ROLL_AXES.indexOf(def.rollAxis ?? 'X'));
    if (type === 'aim') axis = Math.max(0, AIM_AXES.indexOf(def.aimAxis ?? 'PositiveX'));
    constraints.push({ type, destination, source, axis, weight: def.weight ?? 1 });
  });
  return constraints;
}
