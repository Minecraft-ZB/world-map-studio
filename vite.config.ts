import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  base: process.env.VITE_PUBLIC_BASE || './',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        'embed-host-demo': path.resolve(__dirname, 'examples/embed-host-demo.html'),
        'worldloom-bridge-demo': path.resolve(__dirname, 'examples/worldloom-bridge-demo.html'),
      },
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('react') || id.includes('scheduler')) {
              return 'vendor-react';
            }
            if (id.includes('zod') || id.includes('delaunator') || id.includes('lucide-react')) {
              return 'vendor-libs';
            }
            return 'vendor';
          }
          if (
            id.includes('/src/schema/') ||
            id.includes('/src/engine/') ||
            id.includes('/src/bridge/') ||
            id.includes('/src/runtime/') ||
            id.includes('/src/renderer/') ||
            id.includes('/src/themes/') ||
            id.includes('/src/integration/') ||
            id.includes('/src/adapters/')
          ) {
            return 'wms-core';
          }
          return undefined;
        },
      },
    },
  },
});
