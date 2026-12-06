// A lit scene: a placed key light with a soft shadow, a rim light, an
// environment to reflect, an accessory with a glossy (clearcoat) finish and
// gusty wind in the hair. `?model=/models/other.vrm` picks another file.
import { Engine, VRM } from '@vrmjs/vrm';
import { partyHat } from '../viewer/accessory.ts';

const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
const status = document.querySelector<HTMLDivElement>('#status')!;
const model = new URLSearchParams(location.search).get('model') ?? '/models/VRM1_Constraint_Twist_Sample.vrm';

/** A panorama painted in code, so the example needs no image file: a dim room with a bright window and a warm lamp. */
async function paintedRoom(): Promise<Blob> {
  const panorama = new OffscreenCanvas(1024, 512);
  const g = panorama.getContext('2d')!;
  const wall = g.createLinearGradient(0, 0, 0, 512);
  wall.addColorStop(0, '#39445c');
  wall.addColorStop(0.55, '#262b3a');
  wall.addColorStop(1, '#17120f');
  g.fillStyle = wall;
  g.fillRect(0, 0, 1024, 512);
  g.fillStyle = '#f4f8ff';
  g.fillRect(600, 130, 150, 150); // the window
  g.fillStyle = '#ffb060';
  g.beginPath();
  g.arc(240, 200, 34, 0, Math.PI * 2); // the lamp
  g.fill();
  return panorama.convertToBlob();
}

try {
  const engine = await Engine.create(canvas);
  engine.background = [0.09, 0.1, 0.14, 1];
  engine.camera = { position: [0.6, 1.4, 1.9], target: [0, 1.25, 0], fov: 30, near: 0.05, far: 100 };

  // Key light: from the front right, above. It casts the shadow.
  engine.light = { position: [1.5, 2.6, 2], target: [0, 1, 0], color: [1, 0.96, 0.9], intensity: 2.2 };
  engine.shadow = { enabled: true, mapSize: 2048, radius: 2 };
  // Rim light: a cool lamp behind the avatar's shoulder.
  engine.lights = [{ type: 'point', position: [-0.9, 1.7, -0.9], color: [0.5, 0.7, 1], intensity: 6 }];
  engine.ambient.intensity = 0.2;

  // Something for glossy surfaces to reflect, and soft light from all around.
  await engine.setEnvironmentMap(await paintedRoom());
  engine.environment.intensity = 0.8;

  const vrm = await VRM.load(model, { engine });
  status.textContent = `${vrm.meta?.name ?? 'model'} (${engine.backend.kind})`;

  // An accessory: any .glb, here one built in code. It follows the head.
  if (vrm.humanoid?.getBoneNode('head') !== undefined) {
    const hat = await VRM.load(partyHat(), { engine });
    vrm.attach(hat, { bone: 'head', position: [0, 0.2, 0] });
  }

  // Hair and clothes: the same motion at any frame rate, no sinking into the body, gusty wind.
  vrm.springs.physics = { frameRateIndependent: true, boneCollision: true };
  engine.wind = [0.4, 0, 0.15];
  engine.windTurbulence = { strength: 0.8, frequency: 0.6, scale: 1.5 };

  let time = 0;
  engine.onFrame = (dt) => {
    time += dt;
    vrm.humanoid?.setEuler('leftUpperArm', 0, 0, -1.15);
    vrm.humanoid?.setEuler('rightUpperArm', 0, 0, 1.15);
    vrm.humanoid?.setEuler('head', 0.05, Math.sin(time * 0.6) * 0.35, 0);
    // Turn the room slowly: watch the window slide across the hat.
    engine.environment.rotation = time * 0.3;
  };
  engine.start();
} catch (error) {
  status.textContent = String(error);
  console.error(error);
}
