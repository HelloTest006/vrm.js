// Writes OSC packets, for the VMC test sender and the tests.
const padded = (text) => {
  const bytes = Buffer.from(text);
  return Buffer.concat([bytes, Buffer.alloc(4 - (bytes.length & 3))]);
};

/** One message: numbers are sent as floats, strings as strings. */
export function oscMessage(address, ...args) {
  const parts = [padded(address), padded(`,${args.map((arg) => (typeof arg === 'string' ? 's' : 'f')).join('')}`)];
  for (const arg of args) {
    if (typeof arg === 'string') parts.push(padded(arg));
    else {
      const float = Buffer.alloc(4);
      float.writeFloatBE(arg);
      parts.push(float);
    }
  }
  return Buffer.concat(parts);
}

/** A bundle of messages, to go out as one packet. */
export function oscBundle(...messages) {
  const parts = [padded('#bundle'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 1])];
  for (const message of messages) {
    const length = Buffer.alloc(4);
    length.writeInt32BE(message.length);
    parts.push(length, message);
  }
  return Buffer.concat(parts);
}
