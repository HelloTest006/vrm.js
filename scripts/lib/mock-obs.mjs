// A stand-in for OBS's WebSocket server (obs-websocket 5), for tests: the
// hello / identify handshake with optional password, BroadcastCustomEvent
// relayed to every identified client, and GetVersion.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const sha = (text) => createHash('sha256').update(text).digest('base64');

function frame(text) {
  const payload = Buffer.from(text);
  const header = payload.length < 126 ? Buffer.from([0x81, payload.length]) : payload.length < 65536 ? Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]) : null;
  if (header) return Buffer.concat([header, payload]);
  const long = Buffer.alloc(10);
  long[0] = 0x81;
  long[1] = 127;
  long.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([long, payload]);
}

/** Starts the server. Returns `{ port, clients, requests, close }`. */
export async function mockObsWebSocket({ password = '' } = {}) {
  const clients = new Set();
  const requests = [];
  const server = createServer();
  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const client = { socket, identified: false };
    const send = (message) => socket.writable && socket.write(frame(JSON.stringify(message)));
    const close = (code) => {
      const body = Buffer.alloc(2);
      body.writeUInt16BE(code);
      socket.end(Buffer.concat([Buffer.from([0x88, 2]), body]));
    };
    const salt = randomBytes(16).toString('base64');
    const challenge = randomBytes(16).toString('base64');
    send({ op: 0, d: { obsWebSocketVersion: '5.5.0', rpcVersion: 1, ...(password ? { authentication: { challenge, salt } } : {}) } });

    let buffered = Buffer.alloc(0);
    let text = '';
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (buffered.length < 2) return;
        const fin = (buffered[0] & 0x80) !== 0;
        const opcode = buffered[0] & 15;
        let length = buffered[1] & 127;
        let offset = 2;
        if (length === 126) {
          if (buffered.length < 4) return;
          length = buffered.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffered.length < 10) return;
          length = Number(buffered.readBigUInt64BE(2));
          offset = 10;
        }
        if (buffered.length < offset + 4 + length) return;
        const mask = buffered.subarray(offset, offset + 4);
        const payload = Buffer.from(buffered.subarray(offset + 4, offset + 4 + length));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        buffered = buffered.subarray(offset + 4 + length);
        if (opcode === 8) return socket.end();
        if (opcode !== 1 && opcode !== 0) continue;
        text += payload.toString();
        if (!fin) continue;
        const { op, d } = JSON.parse(text);
        text = '';
        if (op === 1) {
          if (password && d.authentication !== sha(sha(password + salt) + challenge)) return close(4009);
          client.identified = true;
          clients.add(client);
          send({ op: 2, d: { negotiatedRpcVersion: 1 } });
        } else if (op === 6 && client.identified) {
          requests.push(d.requestType);
          if (d.requestType === 'BroadcastCustomEvent') {
            const event = frame(JSON.stringify({ op: 5, d: { eventType: 'CustomEvent', eventIntent: 1, eventData: d.requestData.eventData } }));
            for (const other of clients) if (other.socket.writable) other.socket.write(event);
            send({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: { result: true, code: 100 } } });
          } else if (d.requestType === 'GetVersion') {
            send({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: { result: true, code: 100 }, responseData: { obsVersion: 'mock' } } });
          } else {
            send({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: { result: false, code: 204, comment: 'unknown request' } } });
          }
        }
      }
    });
    const gone = () => clients.delete(client);
    socket.on('close', gone);
    socket.on('error', gone);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    clients,
    requests,
    close: () => {
      for (const client of clients) client.socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
