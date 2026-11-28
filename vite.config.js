import { defineConfig } from 'vite';

export default defineConfig({
  // Manifold trae su propio .wasm: no lo pre-empaquetamos para que Vite resuelva bien la URL.
  optimizeDeps: { exclude: ['manifold-3d'] },
  worker: { format: 'es' },
  build: { target: 'es2022' },
  esbuild: { target: 'es2022' },
});
