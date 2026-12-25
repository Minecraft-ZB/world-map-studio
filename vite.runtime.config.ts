import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, transformWithEsbuild, type Plugin } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Vite 6 overrides `minifyWhitespace: false` inside its internal post `renderChunk`
 * plugin for `formats: ['es']` library builds. Because `dist/world-map-runtime.mjs` is
 * a standalone offline browser runtime artifact loaded directly via `<script type="module">`,
 * run full esbuild minification in `generateBundle` (after all renderChunk passes) while
 * keeping valid ES module exports and sourcemap output intact.
 */
function minifyStandaloneRuntimeEsm(): Plugin {
  return {
    name: 'wms-minify-runtime-esm',
    enforce: 'post',
    async generateBundle(_options, bundle) {
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== 'chunk' || !fileName.endsWith('.mjs')) continue;
        const result = await transformWithEsbuild(output.code, fileName, {
          minify: true,
          target: 'es2022',
          format: 'esm',
          sourcemap: false,
        });
        output.code = result.code;
      }
    },
  };
}

/**
 * Standalone Offline Browser ESM Runtime Build (`vite.runtime.config.ts`)
 *
 * Outputs single-file zero-React / zero-Zod / zero-engine offline browser artifacts into `dist/`:
 *   - `dist/world-map-runtime.mjs` (< 250 KB)
 *   - `dist/world-map-runtime.css`
 *
 * Designed to be loaded directly by SillyTavern / WorldLoom or any host web page
 * via `<script type="module">` or dynamic `import()` without external CDN or React.
 */
export default defineConfig({
  plugins: [minifyStandaloneRuntimeEsm()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: true,
    cssCodeSplit: false,
    lib: {
      entry: path.resolve(__dirname, 'src/runtime/runtimeBundleEntry.ts'),
      name: 'WorldMapRuntime',
      formats: ['es'],
      fileName: () => 'world-map-runtime.mjs',
      cssFileName: 'world-map-runtime',
    },
    rollupOptions: {
      treeshake: {
        // Only CSS side-effect imports must be preserved; all pure TS modules in
        // bridge/renderer/engine/schema can be safely tree-shaken when unused.
        moduleSideEffects: (id) => /\.css(?:\?|$)/.test(id),
      },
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
