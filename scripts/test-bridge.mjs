// Checks a VMC bridge end to end (UDP in, WebSocket out): the Node one, or a built program.
//   node scripts/test-bridge.mjs node packages/vmc-bridge/bridge.mjs
//   node scripts/test-bridge.mjs packages/vmc-bridge/dist/vmc-bridge-windows-x64.exe
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { oscBundle, oscMessage } from './lib/osc.mjs';
const [command, ...rest] = process.argv.slice(2);
const bridge = spawn(command, [...rest, '--port', '0', '--ws', '0', '--origin', 'http://ok.example']);
let text = '';
bridge.stdout.on('data', (d) => (text += d));
bridge.stderr.on('data', (d) => (text += d));
const line = await new Promise((resolve) => bridge.stdout.once('data', (d) => resolve(String(d))));
const [, udpPort, url] = /udp 127\.0\.0\.1:(\d+) -> (ws:\S+)/.exec(line);
const results = [];
const open = (origin) => new Promise((resolve) => {
  const ws = new WebSocket(url, { headers: { Origin: origin } });
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => resolve(ws);
  ws.onerror = () => resolve(null);
});
// Node's WebSocket does not let the Origin be set, so the handshake is checked by hand too.
const raw = async (origin) => {
  const { connect } = await import('node:net');
  return new Promise((resolve) => {
    const s = connect(Number(new URL(url).port), '127.0.0.1', () => s.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${origin ? `Origin: ${origin}\r\n` : ''}\r\n`));
    let got = Buffer.alloc(0);
    s.on('data', (d) => { got = Buffer.concat([got, d]); });
    setTimeout(() => { resolve({ s, head: got.toString('latin1') }); }, 300);
  });
};
const bad = await raw('http://evil.example');
results.push(['refuses another site', bad.head.startsWith('HTTP/1.1 403')]);
bad.s.destroy();
const good = await raw('http://ok.example');
// The RFC 6455 sample key gives this accept value.
results.push(['handshake (RFC sample key)', good.head.includes('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=')]);
const plain = await fetch(url.replace('ws:', 'http:')).then((r) => r.status).catch(() => 0);
results.push(['plain HTTP gets 426', plain === 426]);

const sender = createSocket('udp4');
const small = oscMessage('/VMC/Ext/Blend/Apply');
const big = oscBundle(...Array.from({ length: 60 }, (_, i) => oscMessage('/VMC/Ext/Bone/Pos', `Bone${i}`, 1, 2, 3, 0, 0, 0, 1)));
let frames = Buffer.alloc(0);
good.s.removeAllListeners('data');
good.s.on('data', (d) => { frames = Buffer.concat([frames, d]); });
sender.send(small, Number(udpPort), '127.0.0.1');
sender.send(big, Number(udpPort), '127.0.0.1');
// A ping gets a pong with the same payload.
good.s.write(Buffer.from([0x89, 0x82, 1, 2, 3, 4, 0x41 ^ 1, 0x42 ^ 2]));
await new Promise((r) => setTimeout(r, 500));
// Frames come in no promised order (the pong against the packets): sort them out by kind.
const got = [];
for (let o = 0; o + 2 <= frames.length; ) {
  const long = frames[o + 1] === 126;
  const length = long ? frames.readUInt16BE(o + 2) : frames[o + 1];
  const start = o + (long ? 4 : 2);
  got.push({ opcode: frames[o] & 15, fin: frames[o] >> 7, long, payload: frames.subarray(start, start + length) });
  o = start + length;
}
const data = got.filter((f) => f.opcode === 2 && f.fin === 1);
const pong = got.find((f) => f.opcode === 10);
results.push(['a short packet arrives unchanged', data.some((f) => !f.long && f.payload.equals(small))], [`a long packet (${big.length} bytes) arrives unchanged`, data.some((f) => f.long && f.payload.equals(big))]);
results.push(['two packets, two frames', data.length === 2 && got.length === 3]);
results.push(['ping is answered', pong?.payload.toString() === 'AB']);
// 2000 packets in a burst to a page that reads: none garbled.
frames = Buffer.alloc(0);
for (let i = 0; i < 2000; i++) sender.send(big, Number(udpPort), '127.0.0.1');
await new Promise((r) => setTimeout(r, 1500));
let ok = true, count = 0;
for (let o = 0; o + 4 <= frames.length; o += 4 + big.length, count++) ok &&= frames[o] === 0x82 && frames.readUInt16BE(o + 2) === big.length;
results.push([`a burst stays in frame (${count} of 2000 arrived)`, ok && count > 20 && frames.length === count * (4 + big.length)]);
good.s.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0]));
await new Promise((r) => setTimeout(r, 300));
results.push(['close is answered and logged', /page gone; 0 now/.test(text)]);
for (const [name, pass] of results) console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`);
sender.close(); bridge.kill();
process.exit(results.every(([, p]) => p) ? 0 : 1);
