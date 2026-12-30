// The login window is a normal browser with its own profile. Never attach to a
// user's running browser or import its cookies. Only generation uses Playwright.
const childProcess = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const HOME = 'https://gemini.google.com/app'
const EDITOR = 'rich-textarea [contenteditable="true"]:not(.ql-clipboard)'
const REPLY = 'model-response,[data-test-id="model-response"]'
const CHAT = 'user-query,[data-test-id="user-query"],' + REPLY
const SIGN_IN = 'a[href*="accounts.google.com/ServiceLogin"],a[href*="accounts.google.com/AccountChooser"],.sign-in-button'
const ACCOUNT = 'a[href*="SignOutOptions"],[aria-label*="Google Account" i],[aria-label*="Google 账号"],[aria-label*="Google 帐号"],[aria-label*="Google 帳戶"],[data-test-id="bard-account-switcher"]'
const LOGIN_HINT = '请在模型服务的「Gemini 内置」中登录，完成后关闭专用登录窗口。'
const ALERTS = 'response-error,.response-error,[data-test-id="response-error"],[role="alert"],.mat-mdc-snack-bar-label'
const LIMIT = /quota|too many requests|reached.*limit|limit.*reached|额度|已达.*上限|请求过于频繁/i
const LIMIT_HINT = 'Gemini 账号已达到额度或频率上限，请稍后再试或降低并发数。'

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
class PauseError extends GeminiError {}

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

async function checkSession(page, receiving = false) {
  const session = await page.waitForFunction(([editor, account, signIn, alerts, limit, receiving]) => {
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'
    const shown = selector => [...document.querySelectorAll(selector)].some(visible)
    const away = location.origin !== 'https://gemini.google.com'
    if (away || shown(signIn) || [...document.querySelectorAll('button,a')].some(el =>
      visible(el) && /^(登录|登入|sign in)$/i.test(el.innerText?.trim()))) {
      // 页面加载和切换对话时可能短暂显示登录入口。确认期间禁止填写或发送。
      window.geminiLoginSince ??= Date.now()
      if (Date.now() - window.geminiLoginSince < 1500) return false
      return away && location.origin !== 'https://accounts.google.com' ? 'redirect' : 'login'
    }
    delete window.geminiLoginSince
    if ([...document.querySelectorAll(alerts)].some(el => visible(el) && limit.test(el.innerText))) return 'limit'
    if (receiving || (shown(editor) && document.querySelector(account))) return 'ready'
    return false
  }, [EDITOR, ACCOUNT, SIGN_IN, ALERTS, LIMIT, receiving], { timeout: 25000, polling: 300 })
  const state = await session.jsonValue()
  await session.dispose()
  if (state === 'redirect') throw new PauseError('Gemini 网页发生异常跳转，请检查专用窗口。')
  if (state === 'login') throw new PauseError(LOGIN_HINT)
  if (state === 'limit') throw new PauseError(LIMIT_HINT)
}

function atHome(page) {
  return /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/?$/.test(page.url().split(/[?#]/)[0])
}

async function emptyEditor(page) {
  const editor = page.locator(EDITOR).filter({ visible: true }).first()
  await editor.waitFor({ timeout: 12000 })
  // A cloud-synced draft may appear just after the editor. Never overwrite it.
  await page.waitForTimeout(600)
  await checkSession(page)
  if (!atHome(page) || await page.locator(CHAT).count()
      || await editor.evaluate(el => !!el.innerText.trim() || !!el.querySelector('img,video,[contenteditable=false]'))) {
    throw new PauseError('Gemini 当前有草稿或历史对话，已保留。请打开专用窗口处理后重试。')
  }
  return editor
}

async function submit(page, editor, prompt, guard) {
  guard()
  await editor.fill(prompt, { timeout: 10000 })
  const send = page.locator('button.send-button,.send-button.submit button,button[data-test-id="send-button"],button:has([data-mat-icon-name="send"],[fonticon="send"])')
    .or(page.getByRole('button', { name: /^(发送|提交|send|submit)(消息|提示|提示词| message| prompt)?$/i }))
    .filter({ visible: true }).first()
  // 先等到按钮可点击，再复核账号、草稿和其他页面发出的暂停信号。
  await send.click({ trial: true, timeout: 10000 })
  // The new editor can show an enabled button before its pending input update has settled.
  await page.waitForTimeout(550)
  await checkSession(page)
  const normalize = value => value.replace(/[\s\u200b]+/gu, ' ').trim()
  if (!atHome(page) || normalize(await editor.innerText({ timeout: 3000 })) !== normalize(prompt) || await page.locator(CHAT).count()) {
    throw new PauseError('Gemini 输入内容发生变化，已停止发送，请重试。')
  }
  guard()
  await send.click({ timeout: 10000 })
}

async function readReply(page, image, json, onPreview, onReceipt) {
  const poll = ({ image, json, replySelector, signIn, alerts, limit, started, preview }) => {
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'
    const shown = selector => [...document.querySelectorAll(selector)].some(visible)
    if (location.origin !== 'https://gemini.google.com' || shown(signIn)) return { verify: true }
    const errors = document.querySelectorAll(alerts)
    for (const el of errors) {
      if (!visible(el) || !el.innerText.trim()) continue
      if (limit.test(el.innerText)) return { error: 'limit' }
      if (el.matches('response-error,.response-error,[data-test-id="response-error"]') ||
          /something went wrong|try again|failed to send|出了点问题|发送失败|请.*重试/i.test(el.innerText)) return { error: 'failed' }
    }
    const reply = [...document.querySelectorAll(replySelector)].filter(visible).at(-1)
    const generating = shown('pending-response,button[data-test-id="stop-button"],button.stop-button,button[aria-label*="停止生成"],button[aria-label*="停止回答"],button[aria-label*="Stop response" i],button[aria-label*="Stop generating" i]')
      || reply?.matches('[aria-busy="true"]') || [...(reply?.querySelectorAll('[aria-busy="true"],[role="progressbar"]') || [])].some(visible)
    if (!window.geminiSubmitted && (reply || generating || shown('user-query,[data-test-id="user-query"]'))) {
      window.geminiSubmitted = true
      return { received: true }
    }
    if (!window.geminiSubmitted && Date.now() - started > 12000) return { error: 'unconfirmed' }
    if (!reply) return false
    if (image) {
      const img = [...reply.querySelectorAll('img')].find(el =>
        el.complete && el.naturalWidth >= 256 && el.naturalHeight >= 256 && el.getClientRects().length)
      if (img) {
        if (img.naturalWidth * img.naturalHeight > 16777216) return { error: 'size' }
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        canvas.getContext('2d').drawImage(img, 0, 0)
        try { return { data: canvas.toDataURL('image/png').split(',')[1] } }
        catch { return { src: img.currentSrc } }
      }
    }
    const actions = reply.querySelector('button.copy-button,button[data-test-id="copy-button"],button[aria-label*="复制"],button[aria-label*="Copy" i],message-actions')
    const content = [...reply.querySelectorAll('message-content, .markdown, .model-response-text')].find(el =>
      !el.closest('model-thoughts, .thoughts, [data-test-id="model-thoughts"]') && visible(el) && el.innerText.trim())
    if (!content?.innerText.trim()) return false
    const code = json && content.querySelector('pre code, pre, code-block code')
    let text = content.innerText.trim()
    if (preview) {
      const current = (code ? code.textContent : text).trim()
      if (current && current !== window.lastGeminiPreview) {
        window.lastGeminiPreview = current
        return { preview: current }
      }
    }
    if (generating) {
      window.lastGeminiText = ''
      return false
    }
    if (code) {
      const candidate = code.textContent.trim()
      try { JSON.parse(candidate); text = candidate } catch { /* Keep the complete response. */ }
    }
    if (window.lastGeminiText !== text) {
      window.lastGeminiText = text
      window.lastGeminiUpdate = Date.now()
      return false
    }
    // Some layouts only render copy actions on hover. Wait longer when the toolbar is absent.
    if (Date.now() - window.lastGeminiUpdate < (image ? 10000 : actions ? 1200 : 4000)) return false
    if (image && reply.querySelector('generated-image, img:not([src])')) return false
    return image ? { error: 'no_image' } : { text }
  }
  const args = { image, json, replySelector: REPLY, signIn: SIGN_IN, alerts: ALERTS, limit: LIMIT, started: Date.now(), preview: !!onPreview }
  const deadline = args.started + (image ? 235000 : onPreview ? 300000 : 140000)
  let result
  do {
    const answer = await page.waitForFunction(poll, args, { polling: 400, timeout: Math.max(1, deadline - Date.now()) })
    result = await answer.jsonValue()
    await answer.dispose()
    if (result.verify) await checkSession(page, true)
    if (result.received) {
      onReceipt()
      onPreview?.('')
    }
    if ('preview' in result) onPreview(result.preview)
  } while (result.verify || result.received || 'preview' in result)
  if (result.error === 'size') throw new GeminiError('Gemini 返回的图片尺寸过大。')
  if (result.error === 'no_image') throw new GeminiError('Gemini 只返回了文字，请检查生图权限或调整提示词。')
  if (result.error) throw new PauseError({
    unconfirmed: 'Gemini 网页未确认收到请求。请检查连接和专用窗口中的对话，未自动重发。',
    limit: LIMIT_HINT,
    failed: 'Gemini 网页提示生成失败，请检查网络和账号状态。未自动重发。',
  }[result.error])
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
    this.nextSubmission = Promise.resolve()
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
    if (current) this.releasing = current.then(ctx => ctx.close()).catch(() => {})
    await this.releasing
  }

  async setup() {
    if (this.busy || this.state === 'login' || this.state === 'checking') return this.status()
    if (!this.browser) {
      this.browser = findBrowser()
      if (!this.browser) return this.status()
      this.profile = path.join(path.dirname(this.profile), this.browser.name)
    }
    if (!fs.existsSync(path.join(this.profile, 'Default'))) return this.login()
    const info = await this.check()
    return info.state === 'signed_out' ? this.login() : info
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
      this.verification = this.withPage(null)
      await this.verification
    } catch (error) {
      if (this.state === 'checking') {
        this.state = 'error'
        this.detail = error.message
      }
    } finally {
      this.verification = null
    }
    return this.status()
  }

  getContext() {
    if (!this.context) {
      const { chromium } = require('playwright-core')
      // A persistent Chrome profile stays locked until the previous process finishes closing.
      const opening = Promise.resolve(this.releasing).then(() => chromium.launchPersistentContext(this.profile, {
        executablePath: this.browser.executablePath,
        headless: true, chromiumSandbox: true, acceptDownloads: false,
        viewport: { width: 1280, height: 820 }, timeout: 20000,
      }))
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
    const guard = () => {
      if (signal?.aborted || this.closing) throw new GeminiError('已取消。')
      if (this.state === 'error' || this.state === 'signed_out') {
        throw new GeminiError('本条未发送。' + this.detail)
      }
    }
    guard()
    clearTimeout(this.idleTimer)
    this.busy++
    // 同一账号的首页会同步草稿。排到网页确认收件为止，之后各页并行等结果。
    const previous = this.nextSubmission
    const turn = Promise.withResolvers()
    const canceled = Promise.withResolvers()
    this.nextSubmission = previous.then(() => turn.promise)
    let page
    const cancel = () => {
      canceled.resolve()
      void page?.close().catch(() => {})
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      await Promise.race([previous, canceled.promise])
      guard()
      const context = await this.getContext()
      guard()
      page = await context.newPage()
      guard()
      await page.goto(HOME, { waitUntil: 'commit', timeout: 30000 })
      await checkSession(page)
      const editor = await emptyEditor(page)
      guard()
      this.state = 'connected'
      this.detail = ''
      if (work) return await work(page, editor, guard, turn.resolve)
    } catch (error) {
      if (signal?.aborted || this.closing) throw new GeminiError('已取消。')
      const failure = error instanceof GeminiError ? error : new PauseError(
        !page ? '无法启动 Gemini，请关闭专用登录窗口后重新检查。'
          : error.name === 'TimeoutError' ? '打开 Gemini 网页超时，请检查网络和登录状态。'
          : 'Gemini 页面连接中断，请检查网络和登录状态。')
      if (failure instanceof PauseError && this.state !== 'signed_out') {
        const logout = failure.message === LOGIN_HINT
        this.state = logout ? 'signed_out' : 'error'
        this.detail = failure.message + ' 已暂停新提交，请在「模型服务 → Gemini 内置」检查连接后再重试。'
        if (logout && signal) this.onSessionChange?.()
        throw new GeminiError(this.detail)
      }
      throw failure
    } finally {
      turn.resolve()
      signal?.removeEventListener('abort', cancel)
      await page?.close().catch(() => {})
      this.busy--
      if (!this.busy && !this.closing) this.idleTimer = setTimeout(() => void this.closeContext(), 90000)
    }
  }

  async run(body, image, signal, onPreview) {
    const prompt = makePrompt(body, image)
    if (this.verification) await this.verification
    return this.withPage(signal, async (page, editor, guard, onReceipt) => {
      let submitted = false
      try {
        await submit(page, editor, prompt, guard)
        submitted = true
        return await readReply(page, image, /json/i.test(prompt), onPreview, onReceipt)
      } catch (error) {
        if (error.name !== 'TimeoutError') throw error
        throw new PauseError(submitted
          ? 'Gemini 等待' + (image ? '图片' : '文本') + '超时，请先查看专用窗口中的对话，未自动重发。'
          : 'Gemini 发送按钮未就绪，请检查专用窗口是否有提示。未自动重发。')
      }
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
      if (req.url === '/setup') return send(200, await this.setup())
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
      if (!image && body.preview === true) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' })
        const result = await this.run(body, false, cancel.signal, preview => {
          if (!res.destroyed) res.write(JSON.stringify({ preview }) + '\n')
        })
        if (!res.destroyed) res.end(JSON.stringify({ result }) + '\n')
        return
      }
      send(200, await this.run(body, image, cancel.signal))
    } catch (error) {
      const data = { error: error instanceof GeminiError ? error.message : 'Gemini 请求失败，请检查输入。' }
      if (res.headersSent) {
        if (!res.destroyed) res.end(JSON.stringify(data) + '\n')
      } else send(400, data)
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
