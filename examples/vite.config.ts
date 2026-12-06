import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  // Sample models are downloaded into bench/public/models (pnpm bench:fetch).
  publicDir: resolve(import.meta.dirname, '../bench/public'),
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, 'index.html'),
        app: resolve(import.meta.dirname, 'app/index.html'),
        basic: resolve(import.meta.dirname, 'basic/index.html'),
        stage: resolve(import.meta.dirname, 'stage/index.html'),
        stageControl: resolve(import.meta.dirname, 'stage/control.html'),
        studio: resolve(import.meta.dirname, 'studio/index.html'),
        viewer: resolve(import.meta.dirname, 'viewer/index.html'),
      },
    },
  },
});
