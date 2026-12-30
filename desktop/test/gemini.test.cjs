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

test('one click opens first login only when necessary, and never on a connection error', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotfilm-setup-'))
  const gem = new DesktopGemini(dir, { name: 'Edge', executablePath: 'msedge.exe' })
  t.after(async () => {
    await gem.stop()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const login = t.mock.method(gem, 'login', async () => ({ state: 'login' }))
  let state = 'connected'
  const check = t.mock.method(gem, 'check', async () => ({ state }))
  assert.equal((await gem.setup()).state, 'login')
  assert.equal(check.mock.callCount(), 0)
  fs.mkdirSync(path.join(gem.profile, 'Default'), { recursive: true })
  assert.equal((await gem.setup()).state, 'connected')
  state = 'error'
  assert.equal((await gem.setup()).state, 'error')
  state = 'signed_out'
  assert.equal((await gem.setup()).state, 'login')
  assert.equal(login.mock.callCount(), 2)
})

test('an idle browser releases the profile before another task opens it', async t => {
  const gem = new DesktopGemini(os.tmpdir(), { name: 'Chrome', executablePath: 'chrome.exe' })
  let release
  gem.context = Promise.resolve({ close: () => new Promise(resolve => { release = resolve }) })
  const next = Object.assign(new EventEmitter(), { close() {} })
  const launch = t.mock.method(require('playwright-core').chromium, 'launchPersistentContext', async () => next)
  const closing = gem.closeContext()
  const opening = gem.getContext()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(launch.mock.callCount(), 0)
  release()
  await closing
  assert.equal(await opening, next)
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

async function browserFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotfilm-gemini-test-'))
  const gem = new DesktopGemini(dir)
  t.after(async () => {
    await gem.stop()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const context = await gem.getContext()
  let html = pageHtml
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }))
  return { gem, context, serve: page => { html = page } }
}

test('script previews show partial JSON before the page finishes, without thought text', {
  skip: !findBrowser(), timeout: 20000,
}, async t => {
  const { gem, serve } = await browserFixture(t)
  serve(pageHtml.replace('document.body.append(result)', `
    result.insertAdjacentHTML('afterbegin', '<model-thoughts><div class="markdown">private</div></model-thoughts>')
    result.setAttribute('aria-busy', 'true')
    result.querySelector('code').textContent = '{"title":"风'
    document.body.append(result)
    setTimeout(() => {
      result.querySelector('code').textContent = '{"title":"风铃"}'
      result.removeAttribute('aria-busy')
    }, 1500)
  `))
  const previews = []
  const result = await gem.run(text('JSON'), false, undefined, value => previews.push(value))
  assert.equal(previews[0], '')
  assert.equal(previews[1], '{"title":"风')
  assert.equal(previews.at(-1), '{"title":"风铃"}')
  assert.equal(result.choices[0].message.content, '{"title":"风铃"}')
})

test('ten isolated browser pages handle mixed jobs, stale drafts, cancellation and logout', {
  skip: !findBrowser(), timeout: 60000,
}, async t => {
  const { gem, context, serve } = await browserFixture(t)
  const initial = context.pages().length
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
  serve(pageHtml.replace('min-height:40px">', 'min-height:40px">保留草稿'))
  await assert.rejects(gem.run(text('停止'), false), /已保留/)
  serve('<a href="https://accounts.google.com/ServiceLogin">登录</a>')
  assert.equal((await gem.check()).state, 'signed_out')
  assert.equal(gem.busy, 0)
  assert.equal(context.pages().length, initial)
})

test('Gemini accepts only completed replies and reports rejected submissions without resending', {
  skip: !findBrowser(), timeout: 40000,
}, async t => {
  const { gem, context, serve } = await browserFixture(t)
  let clicks = 0
  await context.exposeFunction('recordSend', () => { clicks++ })
  serve(pageHtml + `<script>
    document.querySelector('button.send-button').onclick = () => {
      window.recordSend()
      const editor = document.querySelector('rich-textarea div:last-child')
      const input = editor.innerText
      if (input === 'ignored') return
      if (input === 'expired') {
        document.body.innerHTML = '<a href="https://accounts.google.com/ServiceLogin">登录</a>'
        return
      }
      if (input === 'limited') {
        document.body.insertAdjacentHTML('beforeend', '<div role="alert">You have reached your daily limit</div>')
        return
      }
      editor.innerText = ''
      document.body.insertAdjacentHTML('beforeend', '<user-query>请求</user-query><model-response hidden></model-response>')
      const result = document.createElement('model-response')
      document.body.append(result)
      result.innerHTML = '<message-content>未完成</message-content><button data-test-id="stop-button">停止</button>'
      if (input === 'stream') {
        setTimeout(() => {
          result.innerHTML = '<message-content>完整回复</message-content><button hidden aria-label="Stop response"></button>'
        }, 2800)
      } else {
        result.innerHTML += '<message-actions>复制</message-actions>'
        setTimeout(() => {
          const canvas = document.createElement('canvas')
          canvas.width = canvas.height = 256
          result.innerHTML = '<generated-image><img src="' + canvas.toDataURL() + '"></generated-image>'
        }, 5900)
      }
    }
  </script>`)
  assert.equal((await gem.check()).state, 'connected')
  const request = input => gem.run(text(input), false, AbortSignal.timeout(20000))
  const results = await Promise.allSettled([
    request('ignored'), request('limited'), request('stream'),
    gem.run(image('slow picture'), true, AbortSignal.timeout(12000)),
  ])
  assert.match(results[0].reason?.message || '', /未确认.*未自动重发/)
  assert.match(results[1].reason?.message || '', /额度/)
  assert.equal(results[2].value?.choices[0].message.content, '完整回复')
  assert.match(results[3].value?.data[0].b64_json || '', /^iVBOR/)
  await assert.rejects(gem.run(text('expired'), false, AbortSignal.timeout(5000)), /登录/)
  assert.equal(gem.state, 'signed_out')
  assert.equal(clicks, 5)
  assert.equal(gem.busy, 0)
})

test('the new Gemini editor becomes sendable after the button appears and may restore a draft', {
  skip: !findBrowser(), timeout: 18000,
}, async t => {
  const { gem, serve } = await browserFixture(t)
  const editor = `document.querySelector('rich-textarea div:last-child')`
  const delayed = pageHtml.replace('class="send-button">发送', 'aria-label="发送">发送')
    .replace("'.send-button'", "'[aria-label=发送]'")
  serve(delayed + `<script>
    const button = document.querySelector('[aria-label=发送]')
    const ready = button.onclick
    button.onclick = null
    ${editor}.addEventListener('input', () => setTimeout(() => { button.onclick = ready }, 300))
  </script>`)
  assert.equal((await gem.run(text('纸船'), false, AbortSignal.timeout(7000))).choices[0].message.content, '纸船')
  serve(delayed + `<script>
    ${editor}.addEventListener('input', () => setTimeout(() => { ${editor}.innerText = '同步的草稿' }, 200))
  </script>`)
  await assert.rejects(gem.run(text('保留'), false, AbortSignal.timeout(5000)), /发生变化/)
})
