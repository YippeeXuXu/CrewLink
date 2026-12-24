import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Sandboxed Electron preloads must be CommonJS. Keep the authored preload ESM,
// emit a self-contained CJS bridge for BOTH Vite dev and production commands.
const preload = readFileSync(new URL('./electron/preload.mjs', import.meta.url), 'utf8');
const importLine = "import { contextBridge, ipcRenderer, webUtils } from 'electron';";
if (!preload.startsWith(importLine)) throw new Error('Unexpected preload imports');
mkdirSync(new URL('./dist/', import.meta.url), { recursive: true });
writeFileSync(new URL('./dist/preload.cjs', import.meta.url), preload.replace(importLine, "const { contextBridge, ipcRenderer, webUtils } = require('electron');"));
export default defineConfig({
  base: './',
  // Dev uses native Vite JSX transforms and full reload. React Refresh's inline
  // preamble is deliberately disabled so script-src never needs unsafe-inline.
  plugins: react().map(plugin => ({ ...plugin, apply: 'build' })),
  esbuild: { jsx: 'automatic', ...(process.argv.includes('build') ? { drop:['console','debugger'], legalComments:'none' } : {}) },
  server: { host: '127.0.0.1', port: 5173, strictPort: true, hmr: false, cors: false },
  build: { minify:'esbuild', outDir: fileURLToPath(new URL('./dist/renderer/', import.meta.url)), emptyOutDir: true, sourcemap: false,
    rollupOptions:{output:{manualChunks(id){
      if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react';
    }}} },
});
