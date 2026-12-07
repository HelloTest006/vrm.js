// Cross-checks the animation importers against three.js: the BVH and FBX
// readers against BVHLoader and FBXLoader, and the retargeting of a Mixamo
// file against the recipe of three-vrm's Mixamo example. Needs sample files
// in bench/public/models/anim (git-ignored):
//   samba.fbx      three.js examples/models/fbx/Samba Dancing.fbx
//   pirouette.bvh  three.js examples/models/bvh/pirouette.bvh
//   xbot.glb       three.js examples/models/gltf/Xbot.glb
// Files that are missing are skipped.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'bench/public/models/anim');
const threeDir = join(root, 'bench/node_modules/three');
const from = (path) => import(pathToFileURL(join(threeDir, path)).href);
const THREE = await from('build/three.module.js');
const { BVHLoader } = await from('examples/jsm/loaders/BVHLoader.js');
const { FBXLoader } = await from('examples/jsm/loaders/FBXLoader.js');
const { parseBvh, parseFbx, loadAnimationFile, resolveHumanBones, retarget } = await import(pathToFileURL(join(root, 'packages/loader/src/index.ts')).href);

// FBXLoader makes textures for the materials of the file; nothing here looks at them.
globalThis.document ??= { createElementNS: () => ({ addEventListener() {}, removeEventListener() {}, style: {} }) };

let failed = 0;
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` (${detail})` : ''}`);
  if (!ok) failed++;
};
const angle = (a, b) => {
  const d = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return (2 * Math.acos(Math.min(1, d)) * 180) / Math.PI;
};
const degrees = (v) => `${v.toFixed(4)} deg`;

/** The largest angle between our rotation keys and three's track, sampled at our key times. */
function compareRotations(ours, track) {
  const interpolant = track.createInterpolant();
  let worst = 0;
  for (let k = 0; k < ours.times.length; k++) {
    const theirs = interpolant.evaluate(ours.times[k]);
    worst = Math.max(worst, angle(ours.values.subarray(k * 4, k * 4 + 4), theirs));
  }
  return worst;
}

// ---- BVH against BVHLoader -------------------------------------------------------
if (existsSync(join(dir, 'pirouette.bvh'))) {
  const text = readFileSync(join(dir, 'pirouette.bvh'), 'utf8');
  const theirs = new BVHLoader().parse(text);
  const rig = parseBvh(text);
  const clip = rig.clips[0];
  check('bvh: every bone of BVHLoader is a node', theirs.skeleton.bones.every((b) => b.name === 'ENDSITE' || rig.nodes.some((n) => n.name === b.name)), `${rig.nodes.length} nodes`);
  let worst = 0;
  let compared = 0;
  for (const [node, track] of clip.rotations) {
    const other = theirs.clip.tracks.find((t) => t.name === `${rig.nodes[node].name}.quaternion`);
    if (!other) continue;
    compared++;
    worst = Math.max(worst, compareRotations(track, other));
  }
  check('bvh: rotations as BVHLoader reads them', compared > 10 && worst < 0.1, `${compared} tracks, worst ${degrees(worst)}`);
  check('bvh: duration', Math.abs(theirs.clip.duration - clip.rotations.values().next().value.times.at(-1)) < 1e-3);
  const [data] = await loadAnimationFile(readFileSync(join(dir, 'pirouette.bvh')));
  check('bvh: retargets', data.tracks.length > 10 && data.restHipsY > 0, `${data.tracks.length} tracks, rest hips height ${data.restHipsY.toFixed(2)}`);
} else console.log('skip pirouette.bvh');

// ---- FBX against FBXLoader, and the Mixamo recipe ----------------------------------
const MIXAMO = {
  Hips: 'hips', Spine: 'spine', Spine1: 'chest', Spine2: 'upperChest', Neck: 'neck', Head: 'head',
  LeftShoulder: 'leftShoulder', LeftArm: 'leftUpperArm', LeftForeArm: 'leftLowerArm', LeftHand: 'leftHand',
  LeftHandThumb1: 'leftThumbMetacarpal', LeftHandThumb2: 'leftThumbProximal', LeftHandThumb3: 'leftThumbDistal',
  LeftHandIndex1: 'leftIndexProximal', LeftHandIndex2: 'leftIndexIntermediate', LeftHandIndex3: 'leftIndexDistal',
  LeftHandMiddle1: 'leftMiddleProximal', LeftHandMiddle2: 'leftMiddleIntermediate', LeftHandMiddle3: 'leftMiddleDistal',
  LeftHandRing1: 'leftRingProximal', LeftHandRing2: 'leftRingIntermediate', LeftHandRing3: 'leftRingDistal',
  LeftHandPinky1: 'leftLittleProximal', LeftHandPinky2: 'leftLittleIntermediate', LeftHandPinky3: 'leftLittleDistal',
  LeftUpLeg: 'leftUpperLeg', LeftLeg: 'leftLowerLeg', LeftFoot: 'leftFoot', LeftToeBase: 'leftToes',
};
for (const [key, value] of Object.entries(MIXAMO)) {
  if (key.startsWith('Left')) MIXAMO[key.replace('Left', 'Right')] = value.replace('left', 'right');
}

if (existsSync(join(dir, 'samba.fbx'))) {
  const bytes = readFileSync(join(dir, 'samba.fbx'));
  const object = new FBXLoader().parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  object.updateMatrixWorld(true);
  const theirs = object.animations[0];
  const warnings = [];
  const rig = await parseFbx(new Uint8Array(bytes), warnings);
  const clip = rig.clips[0];
  check('fbx: one take', rig.clips.length === object.animations.filter((a) => a.tracks.length > 0).length, `"${clip.name}", ${clip.rotations.size} rotation tracks`);

  let worstRest = 0;
  let rests = 0;
  rig.nodes.forEach((node) => {
    const bone = object.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(node.name));
    if (!bone?.isBone) return;
    rests++;
    worstRest = Math.max(worstRest, angle(node.rotation, bone.quaternion.toArray()));
  });
  check('fbx: rest rotations as FBXLoader reads them', rests > 20 && worstRest < 0.01, `${rests} bones, worst ${degrees(worstRest)}`);

  let worst = 0;
  let compared = 0;
  for (const [node, track] of clip.rotations) {
    const name = THREE.PropertyBinding.sanitizeNodeName(rig.nodes[node].name);
    const other = theirs.tracks.find((t) => t.name === `${name}.quaternion`);
    if (!other) continue;
    compared++;
    worst = Math.max(worst, compareRotations(track, other));
  }
  check('fbx: rotation curves as FBXLoader reads them', compared > 20 && worst < 0.1, `${compared} tracks, worst ${degrees(worst)}`);
  const ourEnd = Math.max(...[...clip.rotations.values()].map((t) => t.times.at(-1)));
  check('fbx: duration', Math.abs(theirs.duration - ourEnd) < 1e-3, `${ourEnd.toFixed(3)} s`);

  // three-vrm's Mixamo recipe: parent's world rest * q * (own world rest)^-1, hips scaled by its rest height.
  const bones = resolveHumanBones(rig, {}, warnings);
  const data = retarget(rig, clip, bones, warnings);
  const mapped = new Map([...bones].map(([bone, node]) => [rig.nodes[node].name.replace(/^mixamorig:?/, ''), bone]));
  const wrong = Object.entries(MIXAMO).filter(([name, bone]) => rig.nodes.some((n) => n.name.replace(/^mixamorig:?/, '') === name) && mapped.get(name) !== bone);
  check('mixamo: bones found as three-vrm maps them', wrong.length === 0 && bones.size >= 50, wrong.length ? wrong.map(([n, b]) => `${n} -> ${mapped.get(n)} not ${b}`).join(', ') : `${bones.size} bones`);
  let worstRecipe = 0;
  let tracks = 0;
  const q = new THREE.Quaternion();
  for (const track of theirs.tracks) {
    const [name, property] = track.name.split('.');
    const bone = MIXAMO[name.replace(/^mixamorig/, '')];
    const node = object.getObjectByName(name);
    if (!bone || property !== 'quaternion') continue;
    const ours = data.tracks.find((t) => t.kind === 'rotation' && t.bone === bone);
    if (!ours) { worstRecipe = 180; continue; }
    const restInverse = node.getWorldQuaternion(new THREE.Quaternion()).invert();
    const parentRest = node.parent.getWorldQuaternion(new THREE.Quaternion());
    const interpolant = track.createInterpolant();
    tracks++;
    for (let k = 0; k < ours.times.length; k++) {
      q.fromArray(interpolant.evaluate(ours.times[k])).premultiply(parentRest).multiply(restInverse);
      worstRecipe = Math.max(worstRecipe, angle(ours.values.subarray(k * 4, k * 4 + 4), q.toArray()));
    }
  }
  check('mixamo: rotations as three-vrm retargets them', tracks >= 50 && worstRecipe < 0.1, `${tracks} tracks, worst ${degrees(worstRecipe)}`);
  const hipsTrack = theirs.tracks.find((t) => t.name === 'mixamorigHips.position');
  const ourHips = data.tracks.find((t) => t.kind === 'hipsPosition');
  const restHeight = object.getObjectByName('mixamorigHips').position.y;
  let worstHips = 0;
  const interpolant = hipsTrack.createInterpolant();
  for (let k = 0; k < ourHips.times.length; k++) {
    const p = interpolant.evaluate(ourHips.times[k]);
    for (let i = 0; i < 3; i++) worstHips = Math.max(worstHips, Math.abs(p[i] / restHeight - ourHips.values[k * 3 + i] / data.restHipsY));
  }
  check('mixamo: hips motion in hips heights', worstHips < 1e-3, `worst ${worstHips.toExponential(1)}, rest height ${data.restHipsY.toFixed(2)}`);
  if (warnings.length) console.log('     warnings:', warnings);
} else console.log('skip samba.fbx');

for (const file of ['xbot.glb', 'soldier.glb']) {
  if (!existsSync(join(dir, file))) { console.log(`skip ${file}`); continue; }
  const warnings = [];
  const list = await loadAnimationFile(readFileSync(join(dir, file)), {}, warnings);
  check(`${file}: retargets`, list.length > 0 && list.every((a) => a.tracks.length > 20 && a.duration > 0), list.map((a) => `${a.name} ${a.tracks.length} tracks ${a.duration.toFixed(2)} s`).join('; '));
  if (warnings.length) console.log('     warnings:', warnings);
}

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
