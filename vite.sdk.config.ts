import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Node-Safe Headless Public SDK Build (`vite.sdk.config.ts`)
 *
 * Outputs a pure zero-React, zero-CSS ESM bundle into `dist/world-map-sdk.mjs`
 * usable directly from Node.js, Web Workers, or external build pipelines.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: false,
    lib: {
      entry: path.resolve(__dirname, 'src/sdk.ts'),
      formats: ['es'],
      fileName: () => 'world-map-sdk.mjs',
    },
    rollupOptions: {
      external: [/^node:/, 'react', 'react-dom', 'lucide-react'],
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
