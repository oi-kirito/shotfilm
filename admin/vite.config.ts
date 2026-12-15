import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const BACKEND = process.env.VITE_BACKEND || 'http://127.0.0.1:8100'

export default defineConfig(({ command }) => ({
  plugins: [react()],
  // 生产构建挂到后端 /admin 下；开发时用根路径，方便直接开 5174
  base: command === 'build' ? '/admin/' : '/',
  server: {
    host: '0.0.0.0',
    port: 5174,
    strictPort: true,
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/static': { target: BACKEND, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
}))
