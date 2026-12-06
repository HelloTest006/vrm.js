// A stand-in for a tracker: sends VMC protocol packets with a head that
// looks around, a mouth that talks and eyes that blink, to try the bridge
// and `VMC` without a camera.
//   node scripts/vmc-send.mjs [--port 39539] [--host 127.0.0.1] [--rate 30]
import { createSocket } from 'node:dgram';
import { oscBundle, oscMessage } from './lib/osc.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const port = Number(option('port', 39539));
const host = option('host', '127.0.0.1');
const rate = Number(option('rate', 30));

/** A rotation from Euler angles in Unity's axes (X pitch down, Y yaw to the avatar's right, Z roll), as x, y, z, w. */
const euler = (x, y, z) => {
  const [c1, c2, c3] = [Math.cos(x / 2), Math.cos(y / 2), Math.cos(z / 2)];
  const [s1, s2, s3] = [Math.sin(x / 2), Math.sin(y / 2), Math.sin(z / 2)];
  return [s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3];
};

const socket = createSocket('udp4');
const start = performance.now();
console.log(`sending VMC to ${host}:${port} at ${rate} a second; Ctrl+C stops`);
setInterval(() => {
  const t = (performance.now() - start) / 1000;
  const blink = t % 3.7 < 0.12 ? 1 : 0;
  const packet = oscBundle(
    oscMessage('/VMC/Ext/OK', 1),
    oscMessage('/VMC/Ext/T', t),
    oscMessage('/VMC/Ext/Root/Pos', 'root', 0, 0, 0, 0, 0, 0, 1),
    oscMessage('/VMC/Ext/Bone/Pos', 'Hips', 0, 0.9, 0, 0, 0, 0, 1),
    oscMessage('/VMC/Ext/Bone/Pos', 'Spine', 0, 0.1, 0, ...euler(0, Math.sin(t * 0.7) * 0.06, Math.sin(t * 0.5) * 0.03)),
    oscMessage('/VMC/Ext/Bone/Pos', 'Neck', 0, 0.3, 0, ...euler(Math.sin(t * 1.1) * 0.05, Math.sin(t * 0.9) * 0.15, 0)),
    oscMessage('/VMC/Ext/Bone/Pos', 'Head', 0, 0.1, 0, ...euler(Math.sin(t * 1.3) * 0.12, Math.sin(t * 0.9) * 0.3, Math.sin(t * 0.6) * 0.1)),
    oscMessage('/VMC/Ext/Bone/Pos', 'LeftEye', 0, 0, 0, ...euler(0, Math.sin(t * 2) * 0.2, 0)),
    oscMessage('/VMC/Ext/Bone/Pos', 'RightEye', 0, 0, 0, ...euler(0, Math.sin(t * 2) * 0.2, 0)),
    oscMessage('/VMC/Ext/Blend/Val', 'A', Math.max(0, Math.sin(t * 9)) * (Math.sin(t * 0.8) > 0 ? 0.8 : 0)),
    oscMessage('/VMC/Ext/Blend/Val', 'Blink', blink),
    oscMessage('/VMC/Ext/Blend/Val', 'Joy', Math.max(0, Math.sin(t * 0.3)) * 0.5),
    oscMessage('/VMC/Ext/Blend/Apply'),
  );
  socket.send(packet, port, host);
}, 1000 / rate);
