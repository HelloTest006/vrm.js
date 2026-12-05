import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// Cross-origin isolation raises performance.now() resolution from 100µs to
// 5µs in Chromium, which matters for sub-millisecond per-frame timings.
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  server: { headers: isolation },
  preview: { headers: isolation },
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        'three-vrm': resolve(import.meta.dirname, 'three-vrm.html'),
        compare: resolve(import.meta.dirname, 'compare.html'),
        vrmjs: resolve(import.meta.dirname, 'vrmjs.html'),
        'core-cpu': resolve(import.meta.dirname, 'core-cpu.html'),
      },
    },
  },
});
