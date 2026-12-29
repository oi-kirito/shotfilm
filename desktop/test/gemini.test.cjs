const test = require('node:test')
const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DesktopGemini, makePrompt, findBrowser } = require('../gemini.cjs')

const text = content => ({ model: 'gemini-web', messages: [{ role: 'user', content }] })
const image = prompt => ({ model: 'gemini-web-image', ratio: '16:9', prompt })

test('keep the conversation and reject unsupported inputs before opening a browser', () => {
  assert.equal(makePrompt({ model: 'gemini-web', messages: [
    { role: 'system', content: '写剧本' }, { role: 'user', content: [{ type: 'text', text: '火车' }] },
  ] }), 'system: 写剧本\n\nuser: 火车')
  assert.match(makePrompt(image('山水'), true), /16:9.*\n山水$/)
  assert.throws(() => makePrompt({ ...image('画'), image: 'ref' }, true), /参考图/)
  assert.throws(() => makePrompt(text([{ type: 'image_url' }])), /文本/)
  assert.throws(() => makePrompt({ ...text('a'), tools: [{}] }), /文本/)
})

test('only the current backend may use the private loopback bridge', async t => {
  const gem = new DesktopGemini(os.tmpdir(), null)
  await gem.start()
  t.after(() => gem.stop())
  const { address, port } = gem.server.address()
  assert.equal(address, '127.0.0.1')
  const url = 'http://' + address + ':' + port
  const auth = { Authorization: 'Bearer ' + gem.secret }
  const request = (route, headers) => fetch(url + route, { method: 'POST', headers })
  assert.equal((await request('/status')).status, 403)
  assert.equal((await request('/login', { ...auth, Origin: 'https://example.org' })).status, 403)
  assert.equal((await request('/other', auth)).status, 404)
  assert.deepEqual(await (await request('/status', auth)).json(), { state: 'missing', detail: '', browser: '' })
  assert.equal((await request('/login', auth)).status, 400)
})

test('closing the normal login window checks the saved profile once even when settings are closed', async t => {
  const child = new EventEmitter()
  const spawn = t.mock.method(childProcess, 'spawn', () => child)
  const gem = new DesktopGemini(os.tmpdir(), { name: 'Chrome', executablePath: 'chrome.exe' })
  gem.withPage = async () => { gem.state = 'connected' }
  const refreshed = new Promise(resolve => { gem.onSessionChange = resolve })
  assert.equal((await gem.login()).state, 'login')
  assert.equal((await gem.login()).state, 'login')
  assert.equal(spawn.mock.callCount(), 1)
  const args = spawn.mock.calls[0].arguments[1]
  assert.ok(args.includes('--user-data-dir=' + path.join(os.tmpdir(), 'Gemini', 'Chrome')))
  assert.ok(!args.some(arg => /debugging|extension|automation/.test(arg)))
  child.emit('close', 0)
  await refreshed
  assert.equal(gem.status().state, 'connected')
  await gem.stop()
})

test('finish login only asks our dedicated window to close, and waits for the real close event', {
  skip: process.platform !== 'win32',
}, async t => {
  const child = Object.assign(new EventEmitter(), { pid: 12345 })
  t.mock.method(childProcess, 'spawn', () => child)
  const close = t.mock.method(childProcess, 'execFile', (_cmd, _args, options, done) => {
    assert.equal(options.windowsHide, true)
    done(new Error('window still open'))
  })
  const gem = new DesktopGemini(os.tmpdir(), { name: 'Chrome', executablePath: 'chrome.exe' })
  gem.withPage = async () => { gem.state = 'connected' }
  const refreshed = new Promise(resolve => { gem.onSessionChange = resolve })
  await gem.closeLoginWindow()
  await gem.login()
  assert.equal(close.mock.callCount(), 0)
  assert.equal(await gem.closeLoginWindow(), false)
  assert.equal(gem.status().state, 'login')
  child.emit('close', 0)
  await refreshed
  assert.equal(gem.status().state, 'connected')
  await gem.closeLoginWindow()
  assert.equal(close.mock.callCount(), 1)
  await gem.stop()
})

// Route every URL to a fixture. No account, network access or real generation.
const pageHtml = `<!doctype html><meta charset="utf-8">
  <button aria-label="Google Account">Me</button>
  <rich-textarea><div contenteditable="true" class="ql-clipboard" hidden></div>
    <div contenteditable="true" style="min-height:40px"></div></rich-textarea>
  <button class="send-button">发送</button>
  <script>
  document.querySelector('.send-button').onclick = () => {
    const value = document.querySelector('rich-textarea div:last-child').innerText
    const result = document.createElement('model-response')
    result.innerHTML = '<div class="markdown"></div><button class="copy-button">copy</button>'
    if (value.startsWith('Generate one image.')) {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 256
      const img = new Image()
      img.src = canvas.toDataURL()
      result.append(img)
    } else if (value.includes('JSON')) {
      result.firstChild.innerHTML = '<pre><code>{"ok":true}</code></pre>'
    } else {
      result.firstChild.textContent = value.replace(/\\s+/g, ' ')
    }
    document.body.append(result)
  }
  </script>`

test('ten isolated browser pages handle mixed jobs, stale drafts, cancellation and logout', {
  skip: !findBrowser(), timeout: 60000,
}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotfilm-gemini-test-'))
  const gem = new DesktopGemini(dir)
  t.after(async () => {
    await gem.stop()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const context = await gem.getContext()
  const initial = context.pages().length
  let html = pageHtml
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }))
  assert.equal((await gem.check()).state, 'connected')
  const jobs = Array.from({ length: 10 }, (_, n) => n % 2
    ? gem.run(image('画面 ' + n), true) : gem.run(text('角色 ' + n + '\n第二行'), false))
  assert.equal(gem.busy, 10)
  await assert.rejects(gem.run(text('overflow'), false), /10 路/)
  await assert.rejects(gem.login(), /正在处理/)
  const outputs = await Promise.all(jobs)
  outputs.forEach((result, n) => {
    if (n % 2) assert.match(result.data[0].b64_json, /^iVBOR/)
    else assert.equal(result.choices[0].message.content, '角色 ' + n + ' 第二行')
  })
  assert.equal(context.pages().length, initial)
  const controller = new AbortController()
  const pending = gem.run(text('cancel'), false, controller.signal)
  controller.abort()
  await assert.rejects(pending, /已取消/)
  assert.equal((await gem.run(text('JSON'), false)).choices[0].message.content, '{"ok":true}')
  html = pageHtml.replace('min-height:40px">', 'min-height:40px">保留草稿')
  await assert.rejects(gem.run(text('停止'), false), /已保留/)
  html = '<a href="https://accounts.google.com/ServiceLogin">登录</a>'
  assert.equal((await gem.check()).state, 'signed_out')
  assert.equal(gem.busy, 0)
  assert.equal(context.pages().length, initial)
})
