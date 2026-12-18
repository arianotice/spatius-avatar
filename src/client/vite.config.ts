import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { avatarkitVitePlugin } from '@spatius/avatarkit/vite'

const __dirname = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [react(), avatarkitVitePlugin()],
  root: __dirname,
  build: { rolldownOptions: { input: { main: resolve(__dirname, 'index.html'), check: resolve(__dirname, 'voice-check.html'), avatar: resolve(__dirname, 'avatar-check.html') } } },
  server: {
    // Direct Mode owns 5170-5179, Backend 5180-5189, the LiveKit and Agora demos share 5190-5199. The three
    // modes are meant to be run at the same time, and the ports used to collide.
    port: 5190,
    open: false,
    proxy: { '/api': 'http://127.0.0.1:8790', '/health': 'http://127.0.0.1:8790' },
  },
  resolve: { alias: { '@': __dirname + '/src' } },
})
