import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Standalone Offline Browser ESM Runtime Build (`vite.runtime.config.ts`)
 *
 * Outputs single-file zero-React offline browser artifacts into `dist/`:
 *   - `dist/world-map-runtime.mjs`
 *   - `dist/world-map-runtime.css`
 *
 * Designed to be loaded directly by SillyTavern / WorldLoom or any host web page
 * via `<script type="module">` or dynamic `import()` without external CDN or React.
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
    sourcemap: process.env.WMS_RUNTIME_SOURCEMAP === '1',
    cssCodeSplit: false,
    lib: {
      entry: path.resolve(__dirname, 'src/runtime/entry.ts'),
      name: 'WorldMapRuntime',
      formats: ['es'],
      fileName: () => 'world-map-runtime.mjs',
      cssFileName: 'world-map-runtime',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
        assetFileNames: (assetInfo) => {
          const names = assetInfo.names ?? [];
          if (
            names.some((n) => n.endsWith('.css')) ||
            (typeof assetInfo.name === 'string' && assetInfo.name.endsWith('.css'))
          ) {
            return 'world-map-runtime.css';
          }
          return 'assets/[name]-[hash][extname]';
        },
      },
    },
  },
});
