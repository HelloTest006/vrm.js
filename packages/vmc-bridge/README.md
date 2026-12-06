# @vrmjs/vmc-bridge

Passes a tracker's VMC protocol packets on to web pages.

VMC travels as OSC over UDP, which a web page cannot receive. The bridge
listens for the packets and sends each one, unchanged, to every page
connected to its WebSocket. That is all it does: one file, no dependencies.

```
npx @vrmjs/vmc-bridge
```

| Option | Default | |
| --- | --- | --- |
| `--port` | 39539 | The UDP port trackers send to |
| `--ws` | 39540 | The WebSocket port pages connect to |
| `--host` | 127.0.0.1 | The address both listen on; `0.0.0.0` to take a tracker on another machine |
| `--origin` | any | Only let pages of this site connect; may be given more than once |
| `--quiet` | | Print the first line only |

## Without Node

`bridge.c` is the same bridge as a single small program (about 30 KB) with
the same options. `node scripts/build-bridge.mjs` in the VRM.js repository
builds it for Windows, Linux and macOS (x64 and arm64) into `dist/`, using
zig's C compiler; any C compiler will do for one system:

```
cc -O2 bridge.c -o vmc-bridge          # on Windows, add -lws2_32
```

## On the page

With VRM.js:

```ts
const vmc = await VMC.connect();
vmc.drive(vrm);
```

Without VRM.js, each WebSocket message is one OSC packet as binary.
