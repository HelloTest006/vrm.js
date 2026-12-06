import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain script, shared with the test sender
import { oscBundle, oscMessage } from '../../../scripts/lib/osc.mjs';
import { VMC, parseOsc } from './vmc.ts';
import type { VRM } from './vrm.ts';

const S = Math.fround(Math.SQRT1_2); // as it comes back from a 32-bit float on the wire

/** Enough of an avatar for `drive`: records what the layer is given. */
function fakeAvatar(expressions: string[]) {
  const calls: unknown[][] = [];
  const layer = {
    weight: 0,
    setRotation: (...a: unknown[]) => calls.push(['rotation', ...a]),
    setHipsPosition: (...a: unknown[]) => calls.push(['hips', ...a]),
    setExpression: (...a: unknown[]) => calls.push(['expression', ...a]),
    setLookAt: (...a: unknown[]) => calls.push(['look', ...a]),
    fadeTo: (weight: number) => {
      layer.weight = weight;
    },
    remove: () => calls.push(['removed']),
  };
  const vrm = { motion: { layer: () => layer }, lookAt: {}, expressions: { names: expressions } } as unknown as VRM;
  return { vrm, calls, layer };
}

describe('VMC', () => {
  it('reads OSC messages and bundles, and survives damage', () => {
    const packet = oscBundle(oscMessage('/a', 'text', 1.5), oscBundle(oscMessage('/b/c', 'abc', 'abcd', -2)), oscMessage('/empty'));
    expect(parseOsc(packet)).toEqual([
      { address: '/a', args: ['text', 1.5] },
      { address: '/b/c', args: ['abc', 'abcd', -2] },
      { address: '/empty', args: [] },
    ]);
    const typed = Buffer.concat([Buffer.from('/t\0\0,iTFb\0\0\0'), Buffer.from([0, 0, 0, 7, 0, 0, 0, 2, 9, 8, 0, 0])]);
    expect(parseOsc(typed)).toEqual([{ address: '/t', args: [7, true, false, new Uint8Array([9, 8])] }]);
    for (let cut = 0; cut < packet.length; cut++) expect(() => parseOsc(packet.subarray(0, cut))).not.toThrow();
    expect(parseOsc(packet.subarray(0, 30)).length).toBeLessThan(3);
    expect(parseOsc(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toEqual([]);
  });

  it('turns tracker data into motion on a layer', () => {
    const vmc = VMC.manual();
    const { vrm, calls, layer } = fakeAvatar(['aa', 'blink', 'happy', 'JawOpen']);
    const seen: string[] = [];
    vmc.onMessage = (address) => seen.push(address);
    const driver = vmc.drive(vrm);
    expect(driver.active).toBe(false);
    vmc.receive(
      oscBundle(
        oscMessage('/VMC/Ext/Bone/Pos', 'Head', 1, 2, 3, 0, S, 0, S),
        oscMessage('/VMC/Ext/Bone/Pos', 'LeftThumbProximal', 0, 0, 0, S, 0, 0, S),
        oscMessage('/VMC/Ext/Bone/Pos', 'LeftUpperLeg', 0, 0, 0, 0, 0, 0, 1),
        oscMessage('/VMC/Ext/Bone/Pos', 'Hips', 0, 1, 0, 0, 0, 0, 1),
        oscMessage('/VMC/Ext/Bone/Pos', 'Tail', 0, 0, 0, 0, 0, 0, 1),
        oscMessage('/VMC/Ext/Bone/Pos', 'Head', 0, 0, 0, Number.NaN, 0, 0, 1),
        oscMessage('/VMC/Ext/Blend/Val', 'A', 0.5),
        oscMessage('/VMC/Ext/Blend/Val', 'Joy', 0.25),
        oscMessage('/VMC/Ext/Blend/Val', 'jawOpen', 1),
        oscMessage('/VMC/Ext/Blend/Val', 'Unknown', 1),
      ),
    );
    // Unity's axes to VRM's: X is mirrored, so a turn about Y changes sign.
    expect(vmc.bones.get('head')).toEqual({ position: [-1, 2, 3], rotation: [0, -S, -0, S] });
    expect(calls).toEqual([
      ['rotation', 'head', 0, -S, -0, S],
      ['rotation', 'leftThumbMetacarpal', S, -0, -0, S],
    ]);
    expect(vmc.expressions.size).toBe(0); // values wait for Apply
    calls.length = 0;
    vmc.receive(oscMessage('/VMC/Ext/Blend/Apply'));
    expect(calls).toEqual([
      ['expression', 'aa', 0.5],
      ['expression', 'happy', 0.25],
      ['expression', 'JawOpen', 1],
    ]);
    expect(vmc.expressions.get('Unknown')).toBe(1);
    expect(seen.length).toBe(11);
    expect(driver.active).toBe(true);
    expect(layer.weight).toBe(1);
    expect(vmc.receiving).toBe(true);

    // The eyes become a gaze; legs and hips are taken when asked for.
    calls.length = 0;
    const all = vmc.drive(vrm, { bones: 'all', hipsPosition: true, expressions: false });
    const angle = (20 * Math.PI) / 180;
    vmc.receive(oscMessage('/VMC/Ext/Bone/Pos', 'LeftEye', 0, 0, 0, 0, Math.sin(angle / 2), 0, Math.cos(angle / 2)));
    vmc.receive(oscMessage('/VMC/Ext/Bone/Pos', 'Hips', 0, 1, 0, 0, 0, 0, 1));
    const look = calls.find((call) => call[0] === 'look')!;
    expect(look[1]).toBeCloseTo(-20, 3);
    expect(look[2]).toBeCloseTo(0, 3);
    expect(calls.filter((call) => call[0] === 'hips')).toEqual([['hips', -0, 1, 0]]);
    driver.stop();
    all.stop();
    expect(calls.filter((call) => call[0] === 'removed').length).toBe(2);
  });

  it('gives the avatar back when the data stops', async () => {
    const vmc = VMC.manual();
    const { vrm, layer } = fakeAvatar([]);
    const driver = vmc.drive(vrm, { timeout: 0.15 });
    vmc.receive(oscMessage('/VMC/Ext/Bone/Pos', 'Head', 0, 0, 0, 0, 0, 0, 1));
    expect(layer.weight).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(driver.active).toBe(false);
    expect(layer.weight).toBe(0);
    vmc.receive(oscMessage('/VMC/Ext/Bone/Pos', 'Head', 0, 0, 0, 0, 0, 0, 1));
    expect(layer.weight).toBe(1);
    driver.stop();
  });

  it('receives a tracker through the bridge', async () => {
    const bridge = spawn(process.execPath, [fileURLToPath(new URL('../../vmc-bridge/bridge.mjs', import.meta.url)), '--port', '0', '--ws', '0', '--quiet']);
    try {
      const line = await new Promise<string>((resolve, reject) => {
        bridge.stdout.once('data', (data) => resolve(String(data)));
        bridge.stderr.once('data', (data) => reject(new Error(String(data))));
      });
      const [, udpPort, url] = /udp 127\.0\.0\.1:(\d+) -> (ws:\S+)/.exec(line)!;
      const vmc = await VMC.connect({ url, reconnect: false });
      expect(vmc.connected).toBe(true);
      const sender = createSocket('udp4');
      const packet = oscBundle(oscMessage('/VMC/Ext/Bone/Pos', 'Head', 0, 0, 0, 0, S, 0, S), oscMessage('/VMC/Ext/Blend/Val', 'A', 0.5), oscMessage('/VMC/Ext/Blend/Apply'));
      const got = new Promise<void>((resolve) => {
        vmc.onMessage = (address) => address === '/VMC/Ext/Blend/Apply' && resolve();
      });
      // UDP promises nothing, and the page may not be registered at the first packet: send until one arrives.
      const timer = setInterval(() => sender.send(packet, Number(udpPort), '127.0.0.1'), 20);
      await got;
      clearInterval(timer);
      sender.close();
      expect(vmc.bones.get('head')!.rotation[1]).toBeCloseTo(-S);
      expect(vmc.expressions.get('A')).toBe(0.5);
      vmc.close();
    } finally {
      bridge.kill();
    }
  }, 15_000);
});
