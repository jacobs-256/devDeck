import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  css: {
    modules: {
      // `styles.fhCard` must resolve for `.fh-card`; Vite exports only hyphenated
      // keys by default, so every camelCase lookup returned undefined. `camelCase`
      // keeps both spellings, so existing `styles['some-class']` code still works.
      localsConvention: 'camelCase',
    },
  },
  resolve: {
    alias: [
      {
        find: /^@@components$/,
        replacement: fileURLToPath(new URL('./src/legacy-renderer/ui/index.ts', import.meta.url)),
      },
      {
        find: /^@@components\//,
        replacement: fileURLToPath(new URL('./src/legacy-renderer/ui/', import.meta.url)),
      },
    ],
  },
  clearScreen: false,
  server: {
    port: 5173,
    // tauri.conf.json pins devUrl to 5173; failing fast beats silently moving to
    // another port, which would leave the window pointed at a stale dev server.
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  build: {
    outDir: 'dist',
    target: 'safari15',
    sourcemap: false,
    // Tools are lazy-loaded chunks; a few (terser, pinyin) are intentionally large.
    chunkSizeWarningLimit: 700,
  },
});
