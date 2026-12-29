import { expect, it } from 'vitest'
import { comfyAddress, DEFAULT_COMFY_ADDRESS } from './comfyAddress'

it.each([
  ['8188', '本机', DEFAULT_COMFY_ADDRESS],
  ['http://127.0.0.1:8188/', '本机', DEFAULT_COMFY_ADDRESS],
  [' localhost:8188/ ', '本机', DEFAULT_COMFY_ADDRESS],
  ['0.0.0.0:8188', '本机', DEFAULT_COMFY_ADDRESS],
  ['[::1]:8000', '本机', 'http://[::1]:8000'],
  ['192.168.1.8', '局域网', 'http://192.168.1.8:8188'],
  ['10.0.0.1:9000', '局域网', 'http://10.0.0.1:9000'],
  ['http://172.16.1.5', '局域网', 'http://172.16.1.5'],
  ['gpu.local:80', '局域网', 'http://gpu.local'],
  ['comfy.example.com', '云端', 'https://comfy.example.com'],
  ['comfy.example.com:443/worker', '云端', 'https://comfy.example.com/worker'],
  ['https://localhost:8188', '本机', 'https://localhost:8188'],
  ['HTTPS://GPU.example.com/abc/8188/?view=1#node', '云端', 'https://gpu.example.com/abc/8188'],
  ['https://gpu.example.com/foo/api/system_stats', '云端', 'https://gpu.example.com/foo'],
  ['https://gpu.example.com/index.html#app', '云端', 'https://gpu.example.com'],
  ['http://10.example.com:8888/proxy/', '云端', 'http://10.example.com:8888/proxy'],
])('normalizes %s', (input, kind, address) => {
  expect(comfyAddress(input)).toEqual({ kind, address, error: '' })
  expect(comfyAddress(address).address).toBe(address)
})

it.each(['', '0', '65536', '127.0.0.1:', ':8188', 'http:///path', 'http://', 'http://a b', 'file:///tmp',
  'https://user@example.com', '192.168.0.900:8188', '192.168.0.1:abc', '/system_stats'])('rejects %s', input => {
  expect(comfyAddress(input).error).toBeTruthy()
  expect(comfyAddress(input).address).toBe('')
})
