// The least code that shows an avatar: load it, pose it, start the loop.
// `?model=/models/other.vrm` picks another file.
import { Engine, VRM } from '@vrmjs/vrm';

const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
const status = document.querySelector<HTMLDivElement>('#status')!;
const model = new URLSearchParams(location.search).get('model') ?? '/models/VRM1_Constraint_Twist_Sample.vrm';

try {
  const engine = await Engine.create(canvas);
  const vrm = await VRM.load(model, { engine });
  status.textContent = `${vrm.meta?.name ?? 'model'} (${engine.backend.kind})`;

  engine.ambient.intensity = 0.3 * Math.PI;
  // The eyes follow the camera.
  if (vrm.lookAt) vrm.lookAt.target = engine.camera.position;

  let time = 0;
  engine.onFrame = (dt) => {
    time += dt;
    const humanoid = vrm.humanoid;
    if (humanoid) {
      // Arms down from the T-pose, a slow sway, a wave.
      humanoid.setEuler('leftUpperArm', 0, 0, -1.15);
      humanoid.setEuler('rightUpperArm', 0, 0, -0.5 + Math.sin(time * 5) * 0.25);
      humanoid.setEuler('rightLowerArm', 0, -1.6, 0);
      humanoid.setEuler('spine', 0, Math.sin(time * 0.8) * 0.08, 0);
      humanoid.setEuler('head', Math.sin(time * 1.3) * 0.05, Math.sin(time * 0.6) * 0.2, 0);
    }
    // A blink every three seconds, and a smile that comes and goes.
    vrm.expressions.set('blink', time % 3 < 0.12 ? 1 : 0);
    vrm.expressions.set('happy', 0.5 + 0.5 * Math.sin(time * 0.7));
  };
  engine.start();
} catch (error) {
  status.textContent = String(error);
  console.error(error);
}
