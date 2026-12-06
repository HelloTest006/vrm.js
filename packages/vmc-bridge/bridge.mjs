#!/usr/bin/env node
// VMC bridge for VRM.js: passes a tracker's VMC protocol packets (OSC over
// UDP, which a web page cannot receive) on to pages over a WebSocket. It
// forwards the packets as they are and does nothing else. One file, no
// dependencies.
//
//   npx @vrmjs/vmc-bridge [--port 39539] [--ws 39540] [--host 127.0.0.1] [--origin https://example.com] [--quiet]
//
//   --port    the UDP port trackers send to (39539 is VMC's usual one)
//   --ws      the WebSocket port pages connect to
//   --host    the address both listen on; 0.0.0.0 to take a tracker on another machine
//   --origin  only let pages of this site connect (may be given more than once)
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { createServer } from 'node:http';

const args = process.argv.slice(2);
const options = (name) => args.flatMap((arg, i) => (arg === `--${name}` && args[i + 1] !== undefined ? [args[i + 1]] : []));
const number = (name, fallback) => {
  const value = Number(options(name)[0] ?? fallback);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    console.error(`--${name} takes a port number`);
    process.exit(2);
  }
  return value;
};
if (args.includes('--help') || args.includes('-h')) {
  console.log('vmc-bridge [--port 39539] [--ws 39540] [--host 127.0.0.1] [--origin <site>] [--quiet]\nPasses VMC protocol packets (UDP) on to web pages (WebSocket).');
  process.exit(0);
}
const udpPort = number('port', 39539);
const wsPort = number('ws', 39540);
const host = options('host')[0] ?? '127.0.0.1';
const origins = options('origin');
const quiet = args.includes('--quiet');
const log = (text) => quiet || console.log(text);

/** A packet nobody has read yet is worth nothing a moment later: pages that fall this far behind skip packets. */
const BACKLOG_LIMIT = 256 * 1024;
const pages = new Set();
let packets = 0;

function binaryFrame(payload) {
  const length = payload.length;
  const header = length < 126 ? Buffer.from([0x82, length]) : Buffer.from([0x82, 126, length >> 8, length & 255]);
  return Buffer.concat([header, payload]);
}

const http = createServer((request, response) => {
  response.writeHead(426, { 'Content-Type': 'text/plain' });
  response.end('This is the VRM.js VMC bridge: connect with a WebSocket.\n');
});
http.on('upgrade', (request, socket) => {
  const key = request.headers['sec-websocket-key'];
  const origin = request.headers.origin ?? '';
  if (typeof key !== 'string' || (origins.length > 0 && !origins.includes(origin))) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    if (typeof key === 'string') log(`refused a page of ${origin || 'an unknown site'}`);
    return;
  }
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  pages.add(socket);
  log(`page connected${origin ? ` (${origin})` : ''}; ${pages.size} now`);
  const gone = () => {
    if (pages.delete(socket)) log(`page gone; ${pages.size} now`);
  };
  socket.on('close', gone);
  socket.on('error', gone);
  // Pages have nothing to say to the bridge. Their frames are read only to answer a ping or a close.
  let buffered = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    if (buffered.length > 65536) return socket.destroy();
    while (buffered.length >= 2) {
      const opcode = buffered[0] & 15;
      const length = buffered[1] & 127;
      if (length > 125) return socket.destroy(); // nothing a page sends here is that long
      const size = 2 + (buffered[1] & 128 ? 4 : 0) + length;
      if (buffered.length < size) return;
      const payload = Buffer.from(buffered.subarray(size - length, size));
      if (buffered[1] & 128) for (let i = 0; i < length; i++) payload[i] ^= buffered[2 + (i & 3)];
      buffered = buffered.subarray(size);
      if (opcode === 8) return socket.end(Buffer.from([0x88, 0]));
      if (opcode === 9) socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
    }
  });
});

const udp = createSocket({ type: 'udp4', reuseAddr: true });
udp.on('message', (packet) => {
  if (packet.length === 0 || packet.length > 65535) return;
  if (packets++ === 0) log('receiving from the tracker');
  if (pages.size === 0) return;
  const frame = binaryFrame(packet);
  for (const socket of pages) {
    if (socket.writable && socket.writableLength < BACKLOG_LIMIT) socket.write(frame);
  }
});

const fail = (what, port) => (error) => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${port} (${what}) is in use: is the bridge running already, or another VMC receiver?` : `${what}: ${error.message}`);
  process.exit(1);
};
udp.on('error', fail('UDP', udpPort));
http.on('error', fail('WebSocket', wsPort));
udp.bind(udpPort, host, () => {
  udp.setRecvBufferSize(1 << 20); // room for a tracker's burst while the pages are being served
  http.listen(wsPort, host, () => {
    // Read back so that port 0 (any free port, used by tests) reports the real ones.
    console.log(`VMC bridge: udp ${host}:${udp.address().port} -> ws://${host}:${http.address().port}`);
    log('Set your tracker to send VMC protocol to this UDP port. Ctrl+C stops the bridge.');
  });
});
