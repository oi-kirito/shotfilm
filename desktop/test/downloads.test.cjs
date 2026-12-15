const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { saveDownload } = require('../downloads.cjs')

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotfilm-download-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dest = path.join(dir, 'video.mp4')
  const calls = []
  const deps = {
    window: {}, downloadsDir: dir,
    dialog: {
      showSaveDialog: async () => ({ filePath: dest }),
      showMessageBox: async (_window, options) => {
        assert.equal(fs.readFileSync(dest, 'utf8'), 'video bytes')
        calls.push(options)
        return { response: 0 }
      },
    },
    net: { fetch: async (_url, options) => {
      calls.push(options)
      return new Response('video bytes')
    } },
    shell: { showItemInFolder: (file) => calls.push(file) },
  }
  const request = {
    url: 'http://localhost:8000/static/video.mp4', filename: 'video.mp4',
    token: 'test-token', apiBase: 'http://localhost:8000/api/v1',
  }
  return { dir, dest, calls, deps, request }
}

test('writes complete bytes before reporting success and reveals the saved path', async (t) => {
  const { request, deps, dest, calls, dir } = setup(t)
  assert.deepEqual(await saveDownload(request, deps), { canceled: false, filePath: dest })
  assert.equal(calls[0].headers.Authorization, 'Bearer test-token')
  assert.equal(calls[1].detail, dest)
  assert.equal(calls[2], dest)
  assert.deepEqual(fs.readdirSync(dir), ['video.mp4'])
})

test('canceling the save dialog does not start a download', async (t) => {
  const { request, deps, calls } = setup(t)
  deps.dialog.showSaveDialog = async () => ({ canceled: true })
  assert.deepEqual(await saveDownload(request, deps), { canceled: true })
  assert.equal(calls.length, 0)
})

test('replaces an existing file only after the complete transfer', async (t) => {
  const { request, deps, dest } = setup(t)
  fs.writeFileSync(dest, 'old video')
  await saveDownload(request, deps)
  assert.equal(fs.readFileSync(dest, 'utf8'), 'video bytes')
})

test('failed download preserves an existing destination and removes partial data', async (t) => {
  const { request, deps, dest, dir } = setup(t)
  fs.writeFileSync(dest, 'old video')
  deps.net.fetch = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([1])); controller.error(new Error('disconnected')) },
  }))
  await assert.rejects(saveDownload(request, deps), /disconnected/)
  assert.equal(fs.readFileSync(dest, 'utf8'), 'old video')
  assert.deepEqual(fs.readdirSync(dir), ['video.mp4'])
})

test('does not pass the login token to a CDN', async (t) => {
  const { request, deps, calls } = setup(t)
  request.url = 'https://cdn.example.com/video.mp4'
  await saveDownload(request, deps)
  assert.equal(calls[0].headers.Authorization, undefined)
})

test('HTTP errors do not report success or create a final file', async (t) => {
  const { request, deps, calls, dest } = setup(t)
  deps.net.fetch = async () => new Response('', { status: 404 })
  await assert.rejects(saveDownload(request, deps), /404/)
  assert.equal(fs.existsSync(dest), false)
  assert.equal(calls.length, 0)
})

test('rejects empty content and unsupported download protocols', async (t) => {
  const { request, deps, dest } = setup(t)
  deps.net.fetch = async () => new Response('')
  await assert.rejects(saveDownload(request, deps), /内容为空/)
  assert.equal(fs.existsSync(dest), false)
  await assert.rejects(saveDownload({ ...request, url: 'file:///C:/Windows/win.ini' }, deps), /不支持/)
})
