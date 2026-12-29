// The login window is a normal browser with its own profile. Never attach to a
// user's running browser or import its cookies. Only generation uses Playwright.
const childProcess = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const HOME = 'https://gemini.google.com/app'
const EDITOR = 'rich-textarea [contenteditable="true"]:not(.ql-clipboard)'
const SIGN_IN = 'a[href*="accounts.google.com/ServiceLogin"],a[href*="accounts.google.com/AccountChooser"],.sign-in-button'
const ACCOUNT = 'a[href*="SignOutOptions"],[aria-label*="Google Account" i],[aria-label*="Google 账号"],[aria-label*="Google 帐号"],[aria-label*="Google 帳戶"],[data-test-id="bard-account-switcher"]'
const LOGIN_HINT = '请在模型服务的「Gemini 内置」中登录，完成后关闭专用登录窗口。'

function findBrowser() {
  const locations = [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)
  for (const [name, folder, exe] of [['Chrome', 'Google/Chrome', 'chrome.exe'], ['Edge', 'Microsoft/Edge', 'msedge.exe']]) {
    for (const root of locations) {
      for (const subdir of ['Application', 'Bin']) {
        const executablePath = path.join(root, folder, subdir, exe)
        if (fs.existsSync(executablePath)) return { name, executablePath }
      }
    }
  }
  return null
}

class GeminiError extends Error {}

function makePrompt(body, image) {
  if (image) {
    if (body.model !== 'gemini-web-image' || typeof body.prompt !== 'string' || !body.prompt.trim() || (body.n ?? 1) !== 1) {
      throw new GeminiError('每路需要一条有效的生图提示词。')
    }
    if (body.image || body.ref_images?.length) throw new GeminiError('Gemini 内置目前支持文生图，请移除参考图或切换图生图模型。')
    const ratio = /^\d{1,2}:\d{1,2}$/.test(body.ratio) ? ' Aspect ratio ' + body.ratio + '.' : ''
    return 'Generate one image. Return the image itself.' + ratio + '\n' + body.prompt.trim()
  }
  const messages = body.messages
  if (body.model !== 'gemini-web' || !Array.isArray(messages) || messages.at(-1)?.role !== 'user' || body.tools?.length) {
    throw new GeminiError('Gemini 内置需要以用户消息结尾的文本对话。')
  }
  return messages.map(message => {
    const { role, content } = message || {}
    const text = Array.isArray(content) && content.every(p => p?.type === 'text' && typeof p.text === 'string')
      ? content.map(p => p.text).join('\n') : content
    if (!['system', 'developer', 'user', 'assistant'].includes(role) || typeof text !== 'string' || !text.trim()) {
      throw new GeminiError('Gemini 内置目前只接受文本消息。')
    }
    return messages.length === 1 ? text : role + ': ' + text
  }).join('\n\n')
}

async function checkPage(page) {
  await page.goto(HOME, { waitUntil: 'commit', timeout: 30000 })
  const session = await page.waitForFunction(([editor, account, signIn]) => {
    const visible = selector => [...document.querySelectorAll(selector)].some(el => el.getClientRects().length)
    if (location.origin !== 'https://gemini.google.com') return 'login'
    if (visible(signIn) ||
      [...document.querySelectorAll('button,a')].some(el =>
        el.getClientRects().length && /^(登录|登入|sign in)$/i.test(el.innerText?.trim()))) return 'login'
    if (visible(editor) && document.querySelector(account)) return 'ready'
    if (visible(editor) && document.querySelector(signIn)) return 'login'
    return false
  }, [EDITOR, ACCOUNT, SIGN_IN], { timeout: 25000, polling: 300 })
  if (await session.jsonValue() !== 'ready') throw new GeminiError(LOGIN_HINT)
}

async function submit(page, prompt) {
  const editor = page.locator(EDITOR).first()
  await editor.waitFor({ timeout: 12000 })
  // A cloud-synced draft may appear just after the editor. Never overwrite it.
  await page.waitForTimeout(600)
  const atHome = () => page.url().split(/[?#]/)[0] === HOME
  if (!atHome() || await page.locator('user-query, model-response').count()
      || await editor.evaluate(el => !!el.innerText.trim() || !!el.querySelector('img,video,[contenteditable=false]'))) {
    throw new GeminiError('Gemini 当前有草稿或历史对话，已保留。请打开专用窗口处理后重试。')
  }
  await editor.fill(prompt)
  const send = page.locator('button.send-button,button[data-test-id="send-button"],button:has([data-mat-icon-name="send"],[fonticon="send"])')
    .or(page.getByRole('button', { name: /^(发送|提交|send|submit)(消息|提示|提示词| message| prompt)?$/i }))
    .filter({ visible: true }).first()
  await send.waitFor({ timeout: 10000 })
  const normalize = value => value.replace(/[\s\u200b]+/gu, ' ').trim()
  if (!atHome() || normalize(await editor.innerText()) !== normalize(prompt) || await page.locator('user-query,model-response').count()) {
    throw new GeminiError('Gemini 输入内容发生变化，已停止发送，请重试。')
  }
  await send.click({ timeout: 10000 })
}

async function readReply(page, image, json) {
  const answer = await page.waitForFunction(({ image, json }) => {
    const reply = document.querySelector('model-response')
    const error = document.querySelector('response-error, .response-error, [data-test-id="response-error"]')
    if (error?.innerText.trim()) return { error: true }
    if (!reply) return false
    if (image) {
      const img = [...reply.querySelectorAll('img')].find(el =>
        el.complete && el.naturalWidth >= 256 && el.naturalHeight >= 256 && el.getClientRects().length)
      if (img) {
        if (img.naturalWidth * img.naturalHeight > 16777216) return { error: true }
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        canvas.getContext('2d').drawImage(img, 0, 0)
        try { return { data: canvas.toDataURL('image/png').split(',')[1] } }
        catch { return { src: img.currentSrc } }
      }
    }
    if (document.querySelector('button[aria-label*="停止生成"],button[aria-label*="Stop response" i]')) return false
    if (!reply.querySelector('button.copy-button,button[data-test-id="copy-button"],button[aria-label*="复制"],button[aria-label*="Copy" i],message-actions')) return false
    const content = reply.querySelector('message-content, .markdown')
    if (!content?.innerText.trim()) return false
    const code = json && content.querySelector('pre code, pre, code-block code')
    let text = content.innerText.trim()
    if (code) {
      const candidate = code.textContent.trim()
      try { JSON.parse(candidate); text = candidate } catch { /* Keep the complete response. */ }
    }
    if (window.lastGeminiText !== text) {
      window.lastGeminiText = text
      window.lastGeminiUpdate = Date.now()
      return false
    }
    if (Date.now() - window.lastGeminiUpdate < (image ? 5000 : 1200)) return false
    return image ? { error: true } : { text }
  }, { image, json }, { polling: 400, timeout: image ? 235000 : 140000 })
  const result = await answer.jsonValue()
  if (result.error) throw new GeminiError(image ? 'Gemini 没有返回图片，请检查额度或修改提示词。' : 'Gemini 暂时无法回答，请检查登录和账号额度。')
  if (!image) return { choices: [{ message: { role: 'assistant', content: result.text } }] }
  if (result.src) {
    const url = new URL(result.src)
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.googleusercontent.com') || url.port) {
      throw new GeminiError('Gemini 返回的图片地址无效。')
    }
    const media = await page.request.get(url.href, { maxRedirects: 0, timeout: 20000 })
    try {
      if (!media.ok() || !/^image\/(?:png|webp|jpeg)\b/i.test(media.headers()['content-type'])) {
        throw new GeminiError('Gemini 图片读取失败，请刷新登录。')
      }
      result.data = (await media.body()).toString('base64')
    } finally { await media.dispose() }
  }
  if (!result.data || result.data.length > 24 * 1024 * 1024) throw new GeminiError('图片为空或超过大小限制。')
  return { data: [{ b64_json: result.data }] }
}

class DesktopGemini {
  constructor(dataDir, browser = findBrowser()) {
    this.browser = browser
    this.profile = path.join(dataDir, 'Gemini', browser?.name || 'Chrome')
    this.secret = crypto.randomBytes(32).toString('hex')
    this.state = browser ? 'idle' : 'missing'
    this.detail = ''
    this.busy = 0
    this.server = null
    this.context = null
    this.loginWindow = null
    this.closing = false
  }

  status() {
    return { state: this.state, detail: this.detail, browser: this.browser?.name || '' }
  }

  async closeContext() {
    clearTimeout(this.idleTimer)
    const current = this.context
    this.context = null
    if (current) await current.then(ctx => ctx.close()).catch(() => {})
  }

  async login() {
    if (this.loginWindow || this.state === 'login') return this.status()
    if (!this.browser) throw new GeminiError('未找到 Chrome 或 Edge，请安装其中一个浏览器。')
    if (this.busy || this.state === 'checking') throw new GeminiError('Gemini 正在处理任务，完成后再切换账号。')
    this.state = 'login'
    this.detail = ''
    await this.closeContext()
    if (this.closing) throw new GeminiError('工作区正在关闭。')
    const child = childProcess.spawn(this.browser.executablePath, [
      '--user-data-dir=' + this.profile, '--app=' + HOME, '--no-first-run',
      '--no-default-browser-check', '--disable-background-mode',
    ], { stdio: 'ignore' })
    this.loginWindow = child
    child.once('error', () => {
      this.state = 'error'
      this.detail = '无法打开专用登录窗口，请检查浏览器。'
    })
    child.once('close', () => {
      this.loginWindow = null
      if (!this.closing && this.state === 'login') {
        this.state = 'idle'
        void this.check().then(() => this.onSessionChange?.())
      }
    })
    return this.status()
  }

  async closeLoginWindow() {
    const child = this.loginWindow
    if (!child || this.state !== 'login') return true
    if (process.platform !== 'win32' || !Number.isSafeInteger(child.pid) || child.pid <= 0) return false
    // Only ask our own visible app window to close. A forced exit can lose the login session.
    const command = `
      $ErrorActionPreference = 'Stop'
      $browser = Get-CimInstance Win32_Process -Filter "ProcessId = ${child.pid} AND ParentProcessId = ${process.pid}"
      if (!$browser -or $browser.Name -notin 'chrome.exe','msedge.exe' -or
          !$browser.CommandLine.Contains('--app=${HOME}')) { exit 1 }
      $window = Get-Process -Id $browser.ProcessId
      if ($window.MainWindowTitle -notlike '*Gemini*' -or !$window.CloseMainWindow() -or
          !$window.WaitForExit(4000)) { exit 1 }
    `
    const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    return new Promise(resolve => {
      childProcess.execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', command],
        { windowsHide: true, timeout: 8000 }, error => resolve(!error || this.loginWindow !== child))
    })
  }

  async check() {
    if (!this.browser || this.busy || this.state === 'login') return this.status()
    this.state = 'checking'
    this.detail = ''
    try {
      this.verification = this.withPage(null, async () => {})
      await this.verification
    } catch (error) {
      this.state = error.message === LOGIN_HINT ? 'signed_out' : 'error'
      this.detail = error.message
    } finally {
      this.verification = null
    }
    return this.status()
  }

  getContext() {
    if (!this.context) {
      const { chromium } = require('playwright-core')
      const opening = chromium.launchPersistentContext(this.profile, {
        executablePath: this.browser.executablePath,
        headless: true, chromiumSandbox: true, acceptDownloads: false,
        viewport: { width: 1280, height: 820 }, timeout: 20000,
      })
      const reset = () => { if (this.context === opening) this.context = null }
      this.context = opening
      opening.then(ctx => ctx.once('close', reset), reset)
    }
    return this.context
  }

  async withPage(signal, work) {
    if (!this.browser || this.closing) throw new GeminiError('无法启动 Gemini，请检查 Chrome 或 Edge。')
    if (this.state === 'login') throw new GeminiError(LOGIN_HINT)
    if (this.busy >= 10) throw new GeminiError('Gemini 已达到 10 路上限。')
    clearTimeout(this.idleTimer)
    this.busy++
    let page
    const cancel = () => { void page?.close().catch(() => {}) }
    try {
      const context = await this.getContext()
      if (signal?.aborted || this.closing) throw new GeminiError('已取消。')
      page = await context.newPage()
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) throw new GeminiError('已取消。')
      await checkPage(page)
      this.state = 'connected'
      this.detail = ''
      return await work(page)
    } catch (error) {
      if (error.message === LOGIN_HINT && this.state !== 'signed_out') {
        this.state = 'signed_out'
        this.detail = LOGIN_HINT
        if (signal) this.onSessionChange?.()
      }
      if (error instanceof GeminiError) throw error
      if (!page) throw new GeminiError('无法启动 Gemini，请关闭专用登录窗口后重新检查。')
      if (error.name === 'TimeoutError') throw new GeminiError('Gemini 页面等待超时，请检查登录、网络和账号额度。未自动重发。')
      throw new GeminiError('Gemini 页面连接中断，请检查网络和登录状态。')
    } finally {
      signal?.removeEventListener('abort', cancel)
      await page?.close().catch(() => {})
      this.busy--
      if (!this.busy && !this.closing) this.idleTimer = setTimeout(() => void this.closeContext(), 90000)
    }
  }

  async run(body, image, signal) {
    const prompt = makePrompt(body, image)
    if (this.verification) await this.verification
    return this.withPage(signal, async page => {
      await submit(page, prompt)
      return readReply(page, image, /json/i.test(prompt))
    })
  }

  async handle(req, res) {
    const send = (status, data) => {
      if (!res.destroyed) res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data))
    }
    if (req.method !== 'POST' || req.headers.origin || req.headers.authorization !== 'Bearer ' + this.secret) {
      return send(403, { error: '仅供本机 ShotFilm 使用。' })
    }
    const cancel = new AbortController()
    res.on('close', () => cancel.abort())
    try {
      if (req.url === '/status') return send(200, this.status())
      if (req.url === '/login') return send(200, await this.login())
      if (req.url === '/check') return send(200, await this.check())
      const image = req.url === '/images/generations'
      if (!image && req.url !== '/chat/completions') return send(404, {})
      let content = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        content += chunk
        if (content.length > 1024 * 1024) return send(413, { error: '内容过长，请分段提交。' })
      }
      const body = JSON.parse(content)
      send(200, await this.run(body, image, cancel.signal))
    } catch (error) {
      send(400, { error: error instanceof GeminiError ? error.message : 'Gemini 请求失败，请检查输入。' })
    }
  }

  async start() {
    if (this.server?.listening) return
    this.closing = false
    const server = http.createServer((req, res) => void this.handle(req, res))
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    this.server = server
  }

  async stop() {
    this.closing = true
    this.server?.close()
    this.server?.closeAllConnections()
    this.server = null
    // A visible sign-in window belongs to the user. Never close other browser windows.
    this.loginWindow?.unref()
    await this.closeContext()
  }
}

module.exports = { DesktopGemini, makePrompt, findBrowser }
