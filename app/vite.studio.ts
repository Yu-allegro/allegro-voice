import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
export default defineConfig({
  root: 'studio',
  base: './',
  publicDir: '../public',
  plugins: [vue()],
  build: { outDir: '../dist-studio', emptyOutDir: true, chunkSizeWarningLimit: 1600 },
})
