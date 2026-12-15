import { cpSync } from 'node:fs'
import { basename } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 后端地址：开发时后端跑在 8100，前端 5173 通过代理访问，避免跨域
const BACKEND = process.env.VITE_BACKEND || 'http://127.0.0.1:8100'

export default defineConfig({
  base: '/',
  plugins: [
    react(),
    {
      name: 'shotfilm-public-assets',
      apply: 'build',
      generateBundle({ dir }, _bundle, isWrite) {
        const { publicDir } = this.environment.config
        if (!isWrite || !dir || !publicDir) return
        // 项目包和本地备份不应随静态资源一起发布。
        cpSync(publicDir, dir, {
          recursive: true,
          filter: source => !/\.(?:aicpkg|bak(?:\d+|_.*)?)$/i.test(basename(source)),
        })
      },
    },
  ],
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/static': { target: BACKEND, changeOrigin: true },
      '/thumb': { target: BACKEND, changeOrigin: true },
      '/preview': { target: BACKEND, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    copyPublicDir: false,
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
  },
})
