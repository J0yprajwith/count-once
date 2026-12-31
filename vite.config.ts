import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Relative paths, so the built site works from any folder, including GitHub Pages.
export default defineConfig({
  base: './',
  plugins: [react()],
  // DuckDB brings its own worker and WebAssembly files, which must stay whole.
  optimizeDeps: { exclude: ['@duckdb/duckdb-wasm'] },
})
