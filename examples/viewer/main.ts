import { Engine, VRM, VRMAnimation, type AttachOptions, type Light, type VRMAnimationAction, type VRMSource } from '@vrmjs/vrm';
import { partyHat } from './accessory.ts';

declare global {
  interface Window {
    /** Exposed for tests and for poking at the engine from devtools. */
    engine?: Engine;
    vrm?: VRM;
    viewerError?: string;
    /** Loads a model; resolves once it is in the world. */
    loadModel?: (source: VRMSource) => Promise<VRM>;
    /** Accessories on the current model. */
    accessories?: readonly VRM[];
  }
}

const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
const status = document.querySelector<HTMLDivElement>('#status')!;
const picker = document.querySelector<HTMLSelectElement>('#model')!;
const animate = document.querySelector<HTMLInputElement>('#animate')!;
const wind = document.querySelector<HTMLInputElement>('#wind')!;
const expressionPicker = document.querySelector<HTMLSelectElement>('#expression')!;
const lightAngle = document.querySelector<HTMLInputElement>('#light')!;
const ambientLevel = document.querySelector<HTMLInputElement>('#ambient')!;
const shadows = document.querySelector<HTMLInputElement>('#shadows')!;
const lookAtCamera = document.querySelector<HTMLInputElement>('#look')!;
const playAnimation = document.querySelector<HTMLInputElement>('#play')!;
const viewPicker = document.querySelector<HTMLSelectElement>('#view')!;

const lightType = document.querySelector<HTMLSelectElement>('#lightType')!;
const lightHeight = document.querySelector<HTMLInputElement>('#lightHeight')!;
const lightDistance = document.querySelector<HTMLInputElement>('#lightDistance')!;
const lightIntensity = document.querySelector<HTMLInputElement>('#lightIntensity')!;
const lightColor = document.querySelector<HTMLInputElement>('#lightColor')!;
const skyLevel = document.querySelector<HTMLInputElement>('#sky')!;
const fillLight = document.querySelector<HTMLInputElement>('#fill')!;
const exposure = document.querySelector<HTMLInputElement>('#exposure')!;
const environmentLevel = document.querySelector<HTMLInputElement>('#environment')!;
const physics = document.querySelector<HTMLInputElement>('#physics')!;
const cloth = document.querySelector<HTMLInputElement>('#cloth')!;
const bloom = document.querySelector<HTMLInputElement>('#bloom')!;
const vignette = document.querySelector<HTMLInputElement>('#vignette')!;
const renderScale = document.querySelector<HTMLInputElement>('#renderScale')!;
const frameButton = document.querySelector<HTMLButtonElement>('#frame')!;
const hat = document.querySelector<HTMLInputElement>('#hat')!;
const bonePicker = document.querySelector<HTMLSelectElement>('#bone')!;
const clearAccessories = document.querySelector<HTMLButtonElement>('#clearAccessories')!;
const lightControls = [lightType, lightAngle, lightHeight, lightDistance, lightIntensity, lightColor, ambientLevel, skyLevel, fillLight, environmentLevel, exposure, shadows];

/** '#rrggbb' (sRGB) to linear RGB, which is what lights take. */
function linearColor(hex: string): [number, number, number] {
  const channel = (i: number): number => {
    const v = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return [channel(0), channel(1), channel(2)];
}

/**
 * The key light sits where the sliders put it (around the avatar, at a
 * height and a distance) and shines at the avatar's chest: as a sun
 * (directional, parallel rays) or as a lamp (a point light, which fades with
 * distance). Ambient and sky light go up to pi, as three.js intensities.
 */
function applyLights(engine: Engine): void {
  const yaw = (Number(lightAngle.value) * Math.PI) / 180;
  const distance = Number(lightDistance.value) / 100;
  const target: [number, number, number] = [0, 1, 0];
  const position: [number, number, number] = [Math.sin(yaw) * distance, Number(lightHeight.value) / 100, Math.cos(yaw) * distance];
  const brightness = (Number(lightIntensity.value) / 100) * Math.PI;
  const color = linearColor(lightColor.value);
  if (lightType.value === 'point') {
    // A lamp's light thins out with the square of the distance: scale it so
    // the avatar's chest is lit as brightly as by the sun light.
    const reach = Math.hypot(position[0] - target[0], position[1] - target[1], position[2] - target[2]);
    engine.light = { type: 'point', position, target, color, intensity: brightness * reach * reach };
  } else {
    engine.light = { type: 'directional', position, target, color, intensity: brightness };
  }
  // A dim, cool light from behind on the other side, to lift the shaded side.
  const fill: Light = { position: [-position[0], 1.5, -position[2]], target, color: [0.55, 0.7, 1], intensity: 1.2 };
  engine.lights = fillLight.checked ? [fill] : [];
  engine.ambient.intensity = (Number(ambientLevel.value) / 100) * Math.PI;
  engine.hemisphere = { skyColor: [0.6, 0.8, 1], groundColor: [0.45, 0.35, 0.25], intensity: (Number(skyLevel.value) / 100) * Math.PI };
  // Light from all around: a sky-to-ground gradient, or the panorama image dropped onto the page.
  engine.environment = { skyColor: [0.75, 0.88, 1], horizonColor: [1, 0.95, 0.88], groundColor: [0.3, 0.26, 0.22], intensity: Number(environmentLevel.value) / 100, background: engine.environment.background ?? false };
  engine.exposure = Number(exposure.value) / 100;
  // Fitted to the avatar every frame; a soft two-texel filter.
  engine.shadow = { enabled: shadows.checked, mapSize: 2048, radius: 2 };
}
const params = new URLSearchParams(location.search);

// ---- Orbit camera ----
const orbit = { yaw: 0, pitch: 0.05, distance: 3.2, target: [0, 0.85, 0] as [number, number, number] };

function applyOrbit(engine: Engine): void {
  const cp = Math.cos(orbit.pitch);
  engine.camera.position = [
    orbit.target[0] + Math.sin(orbit.yaw) * cp * orbit.distance,
    orbit.target[1] + Math.sin(orbit.pitch) * orbit.distance,
    orbit.target[2] + Math.cos(orbit.yaw) * cp * orbit.distance,
  ];
  engine.camera.target = [...orbit.target];
}

function installOrbitControls(engine: Engine): void {
  let dragging: { x: number; y: number; pan: boolean } | null = null;
  canvas.addEventListener('pointerdown', (e) => {
    dragging = { x: e.clientX, y: e.clientY, pan: e.button === 2 || e.shiftKey };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragging.x;
    const dy = e.clientY - dragging.y;
    dragging.x = e.clientX;
    dragging.y = e.clientY;
    if (dragging.pan) {
      orbit.target[1] += dy * 0.002 * orbit.distance;
    } else {
      orbit.yaw -= dx * 0.008;
      orbit.pitch = Math.max(-1.4, Math.min(1.4, orbit.pitch + dy * 0.006));
    }
    applyOrbit(engine);
  });
  canvas.addEventListener('pointerup', () => (dragging = null));
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      orbit.distance = Math.max(0.3, Math.min(20, orbit.distance * Math.exp(e.deltaY * 0.001)));
      applyOrbit(engine);
    },
    { passive: false },
  );
}

// ---- Idle motion: arms relaxed, a little sway, blinking ----
let clock = 0;

function idle(dt: number): void {
  // Gusty wind from the avatar's left, in gravity units.
  window.engine!.wind = wind.checked ? [0.45, 0, 0.15] : [0, 0, 0];
  window.engine!.windTurbulence = { strength: 0.8, frequency: 0.6, scale: 1.5 };
  const vrm = loaded;
  if (!vrm?.humanoid) return;
  const h = vrm.humanoid;
  // `?paused` (used by the smoke test) keeps the rest pose.
  const moving = animate.checked && !params.has('paused');
  if (!moving) {
    h.resetPose();
  }
  clock += dt;
  if (moving) {
    const t = clock;
    h.setEuler('leftUpperArm', 0, 0, -1.2 + Math.sin(t * 1.3) * 0.05);
    h.setEuler('rightUpperArm', 0, 0, 1.2 - Math.sin(t * 1.3) * 0.05);
    h.setEuler('leftLowerArm', 0, -0.25, 0);
    h.setEuler('rightLowerArm', 0, 0.25, 0);
    h.setEuler('spine', Math.sin(t * 1.6) * 0.02, Math.sin(t * 0.7) * 0.05, 0);
    h.setEuler('head', Math.sin(t * 0.9) * 0.05, Math.sin(t * 0.5) * 0.15, Math.sin(t * 0.8) * 0.04);
    const rest = h.restHipsPosition;
    h.setHipsPosition(rest[0] + Math.sin(t * 0.8) * 0.01, rest[1] + Math.sin(t * 1.6) * 0.004, rest[2]);
  }
  // A blink every 4 s, 0.15 s long, unless an expression is chosen.
  const chosen = expressionPicker.value;
  const phase = clock % 4;
  const blink = moving && !chosen && phase < 0.15 ? Math.sin((phase / 0.15) * Math.PI) : 0;
  for (const name of vrm.expressions.names) vrm.expressions.set(name, name === chosen ? 1 : name === 'blink' ? blink : 0);
  if (vrm.lookAt) {
    vrm.lookAt.target = lookAtCamera.checked ? window.engine!.camera.position : null;
    vrm.lookAt.yaw = vrm.lookAt.pitch = 0;
  }
}

// ---- Animation (.vrma, .bvh, .fbx, .glb): plays over the idle motion, fading in and out ----
let animation: VRMAnimation | null = null;
let action: VRMAnimationAction | null = null;

async function setAnimation(engine: Engine, source: VRMSource | null): Promise<void> {
  if (source !== null) {
    // `?clip=2` picks another animation of a file that has several.
    const next = await VRMAnimation.load(source, { engine, index: Number(params.get('clip') ?? 0) });
    for (const warning of next.warnings) console.warn(warning);
    action = null; // disposing the old clip stops its actions
    animation?.dispose();
    animation = next;
  }
  updateAction(engine);
}

function updateAction(engine: Engine): void {
  if (!loaded) return;
  if (playAnimation.checked && animation === null) {
    setAnimation(engine, '/models/test.vrma').catch(showError);
    return;
  }
  if (playAnimation.checked && animation && action?.animation !== animation) {
    const next = loaded.play(animation, { fadeIn: action ? 0 : 0.3 });
    if (action?.active) action.crossFadeTo(next, 0.3);
    action = next;
  } else if (!playAnimation.checked && action) {
    action.stop(0.3);
    action = null;
  }
}

// ---- Loading ----
let loaded: VRM | null = null;

// ---- Accessories: models attached to a bone of the avatar ----
const accessories: Array<{ model: VRM; options: AttachOptions; demo: boolean }> = [];

async function addAccessory(engine: Engine, source: VRMSource, options: AttachOptions, demo = false): Promise<void> {
  const model = await VRM.load(source, { engine });
  accessories.push({ model, options, demo });
  attachAccessories();
}

/** Puts every accessory on the current model (again, after another model was loaded). */
function attachAccessories(): void {
  if (!loaded) return;
  for (const { model, options } of accessories) {
    try {
      loaded.attach(model, options);
    } catch (error) {
      console.warn(String(error));  // e.g. a model without that bone
    }
  }
  window.accessories = accessories.map((a) => a.model);
}

function removeAccessories(demoOnly: boolean): void {
  for (let i = accessories.length - 1; i >= 0; i--) {
    if (demoOnly && !accessories[i]!.demo) continue;
    accessories[i]!.model.dispose();
    accessories.splice(i, 1);
  }
  window.accessories = accessories.map((a) => a.model);
}

/** Skirts and coats as separate chains, or tied into a sheet. */
function applyCloth(): void {
  if (!loaded) return;
  loaded.springs.clearLinks();
  if (cloth.checked) loaded.springs.linkCloth();
}

/** Springs as three-vrm simulates them, or with VRM.js's extras. */
function applyPhysics(): void {
  if (!loaded) return;
  const on = physics.checked;
  loaded.springs.physics = { frameRateIndependent: on, boneCollision: on };
  loaded.springs.set({ maxAngle: on ? 100 : 0 });
}

async function load(engine: Engine, source: VRMSource): Promise<VRM> {
  status.textContent = 'loading…';
  const started = performance.now();
  const vrm = await VRM.load(source, { engine });
  loaded?.dispose();
  loaded = vrm;
  attachAccessories();
  applyPhysics();
  applyCloth();
  action = null;
  vrm.view = viewPicker.value as VRM['view'];
  updateAction(engine);
  expressionPicker.replaceChildren(new Option('no expression', ''), ...vrm.expressions.names.map((n) => new Option(n, n)));
  window.vrm = vrm;
  const name = vrm.meta?.name || 'glTF model';
  const authors = vrm.meta?.authors.join(', ');
  status.textContent =
    `${name}${authors ? ` by ${authors}` : ''} · VRM ${vrm.specVersion ?? '-'} · ` +
    `${Math.round(performance.now() - started)} ms · ${engine.backend.kind}` +
    (vrm.warnings.length ? `\n${vrm.warnings.length} warning(s), see console` : '');
  for (const warning of vrm.warnings) console.warn(warning);
  return vrm;
}

try {
  // ?backend=webgl2 (or webgpu) forces a renderer; the default picks WebGPU when it is available.
  const wanted = new URLSearchParams(location.search).get('backend');
  const engine = await Engine.create(canvas, { backend: wanted === 'webgl2' || wanted === 'webgpu' ? wanted : 'auto' });
  window.engine = engine;
  applyLights(engine);
  for (const control of lightControls) control.addEventListener('input', () => applyLights(engine));
  physics.addEventListener('change', applyPhysics);
  cloth.addEventListener('change', applyCloth);
  const applyPost = (): void => {
    engine.postProcessing = bloom.checked || vignette.checked ? { bloom: bloom.checked, vignette: vignette.checked } : null;
  };
  bloom.addEventListener('change', applyPost);
  vignette.addEventListener('change', applyPost);
  renderScale.addEventListener('input', () => (engine.renderScale = Number(renderScale.value) / 100));
  frameButton.addEventListener('click', () => {
    if (!loaded?.bounds) return;
    // From where the camera is looking now; the orbit controls take it from there.
    const { position, target } = engine.camera;
    const camera = engine.frameBounds(loaded.bounds, { direction: [position[0] - target[0], position[1] - target[1], position[2] - target[2]] });
    orbit.target = [...camera.target];
    orbit.distance = Math.hypot(camera.position[0] - camera.target[0], camera.position[1] - camera.target[1], camera.position[2] - camera.target[2]);
    applyOrbit(engine);
  });
  // Click regions: which part of the avatar a click lands on.
  canvas.addEventListener('click', (e) => {
    const hit = loaded?.hitTest(e.offsetX, e.offsetY);
    if (hit) console.log(`clicked the ${hit.region} (${hit.bone})`);
  });
  hat.addEventListener('change', () => {
    // On top of the head, tipped back a little.
    if (hat.checked) addAccessory(engine, partyHat(), { bone: 'head', position: [0, 0.2, -0.02], rotation: [-0.1, 0, 0, 0.995] }, true).catch(showError);
    else removeAccessories(true);
  });
  clearAccessories.addEventListener('click', () => {
    removeAccessories(false);
    hat.checked = false;
  });
  engine.onFrame = idle;
  applyOrbit(engine);
  installOrbitControls(engine);
  window.loadModel = (source) => load(engine, source);
  playAnimation.addEventListener('change', () => updateAction(engine));
  viewPicker.addEventListener('change', () => {
    if (loaded) loaded.view = viewPicker.value as VRM['view'];
  });

  const initial = params.get('model') ?? picker.value;
  picker.value = initial;
  picker.addEventListener('change', () => {
    load(engine, picker.value).catch(showError);
  });

  document.addEventListener('dragover', (e) => {
    e.preventDefault();
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave', () => document.body.classList.remove('dragging'));
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    const file = e.dataTransfer?.files[0];
    const name = file?.name.toLowerCase() ?? '';
    if (file && /\.(vrma|bvh|fbx)$/.test(name)) {
      // Motion-capture and Mixamo files are retargeted onto the avatar as they load.
      playAnimation.checked = true;
      setAnimation(engine, file).catch(showError);
    } else if (file && name.endsWith('.glb')) {
      // A .glb with a humanoid skeleton and animations is an animation; any other is an
      // accessory, which goes on the chosen bone.
      setAnimation(engine, file).then(
        () => {
          playAnimation.checked = true;
          updateAction(engine);
        },
        () => addAccessory(engine, file, { bone: bonePicker.value as NonNullable<AttachOptions['bone']> }).catch(showError),
      );
    } else if (file && (file.type.startsWith('image/') || name.endsWith('.hdr'))) {
      // A panorama image becomes the environment map; a .hdr one is also shown as the sky it is.
      engine
        .setEnvironmentMap(file)
        .then(() => {
          if (environmentLevel.value === '0') environmentLevel.value = '100';
          applyLights(engine);
          if (name.endsWith('.hdr')) {
            engine.environment = { ...engine.environment, background: true };
            if (engine.toneMapping === 'none') engine.toneMapping = 'aces';
          }
        })
        .catch(showError);
    } else if (file) {
      load(engine, file).catch(showError);
    }
  });

  // `?paused` leaves the loop off so a test can drive frames itself.
  if (!params.has('paused')) engine.start();
  if (!params.has('empty')) await load(engine, initial);
  // `?animation=/models/dance.fbx` plays a file from the start.
  const initialAnimation = params.get('animation');
  if (initialAnimation) {
    playAnimation.checked = true;
    await setAnimation(engine, initialAnimation);
  }
} catch (error) {
  showError(error);
}

function showError(error: unknown): void {
  window.viewerError = String(error);
  status.textContent = String(error);
  console.error(error);
}
