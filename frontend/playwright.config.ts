import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  timeout: 150_000,
  expect: { timeout: 10_000 },
  reporter: 'line',
  use: {
    baseURL: process.env.SHOTFILM_WEB_URL || 'http://127.0.0.1:5173',
    channel: 'msedge',
    viewport: { width: 1536, height: 1024 },
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
})
