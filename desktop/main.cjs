const { app, BrowserWindow, clipboard, dialog, ipcMain, net, protocol, screen, shell } = require('electron')
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const path = require('node:path')
const fs = require('node:fs')
const http = require('node:http')
const { pathToFileURL } = require('node:url')
const { autoUpdater } = require('electron-updater')
const { ComfyAgent } = require('./agent.cjs')
const { DesktopUpdater, appendUpdateLog } = require('./updater.cjs')
const { saveDownload } = require('./downloads.cjs')
const { DesktopGemini } = require('./gemini.cjs')
const { modelLinkCode } = require('./model-link.cjs')

const userDataOverride = String(process.env.SHOTFILM_USER_DATA_DIR || '').trim()
const legacyProfile = path.join(app.getPath('appData'), 'shotfilm-desktop')
if (userDataOverride) {
  app.setPath('userData', path.resolve(userDataOverride))
} else if (!fs.existsSync(path.join(app.getPath('userData'), 'shotfilm.db'))
    && fs.existsSync(path.join(legacyProfile, 'shotfilm.db'))) {
  app.setPath('userData', legacyProfile)
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'shotfilm',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
])

let mainWindow = null
let settings = { updateFeedUrl: '' }
let cleanupStarted = false
let cleanupComplete = false
let checkingEdits = false
let backendProcess = null
let backendReady = null
let localApiUrl = ''
const localSessionToken = crypto.randomBytes(32).toString('hex')
const devUrl = !app.isPackaged && process.env.SHOTFILM_DEV_URL
let backendStopping = false
let backendRestartTimer = null
let updater = null
let gemini = null
const hasSingleInstanceLock = app.requestSingleInstanceLock()
let pendingModelLink = modelLinkCode(process.argv)

if (!hasSingleInstanceLock) app.quit()
app.on('second-instance', (_event, argv) => {
  const code = modelLinkCode(argv)
  if (code) pendingModelLink = code
  if (!mainWindow) return
  if (code) mainWindow.webContents.send('models:link')
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
})

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json')
}

function loadSettings() {
  try {
    settings = { ...settings, ...JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) }
  } catch {}
}

function saveSettings() {
  fs.mkdirSync(app.getPath('userData'), { recursive: true })
  fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2), 'utf8')
}

function desktopSecret() {
  if (!settings.secretKey) {
    settings.secretKey = crypto.randomBytes(32).toString('hex')
    saveSettings()
  }
  return settings.secretKey
}

function mcpApiKey() {
  if (!settings.mcpApiKey) {
    settings.mcpApiKey = `sf-${crypto.randomBytes(32).toString('base64url')}`
    saveSettings()
  }
  return settings.mcpApiKey
}

function writeMcpConfig(apiUrl, apiKey) {
  const configPath = path.join(app.getPath('userData'), 'mcp.json')
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        baseUrl: apiUrl,
        apiKey,
      },
      null,
      2,
    ),
    'utf8',
  )
}

function mcpLaunchInfo() {
  if (app.isPackaged) {
    return {
      command: path.join(process.resourcesPath, 'backend', 'ShotFilmBackend.exe'),
      args: ['--mcp'],
    }
  }
  const backendDir = path.resolve(__dirname, '..', 'backend')
  const packaged = path.join(backendDir, 'dist', 'ShotFilmBackend', 'ShotFilmBackend.exe')
  return fs.existsSync(packaged) && process.env.SHOTFILM_DEV_BACKEND !== 'python'
    ? { command: packaged, args: ['--mcp'] }
    : {
        command: path.join(backendDir, '.venv', 'Scripts', 'python.exe'),
        args: [path.join(backendDir, 'desktop_entry.py'), '--mcp'],
      }
}

function mcpInfo() {
  const launch = mcpLaunchInfo()
  const configPath = path.join(app.getPath('userData'), 'mcp.json')
  let enabled = false
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    enabled = Boolean(
      localApiUrl &&
        config.baseUrl === localApiUrl &&
        String(config.apiKey || '').trim(),
    )
  } catch {}
  return {
    ...launch,
    configPath,
    enabled,
  }
}

function mcpConfigText(format) {
  const launch = mcpLaunchInfo()
  if (format === 'codex') {
    return [
      '[mcp_servers.shotfilm]',
      `command = ${JSON.stringify(launch.command)}`,
      `args = ${JSON.stringify(launch.args)}`,
      'startup_timeout_sec = 60',
    ].join('\n')
  }
  return JSON.stringify(
    {
      mcpServers: {
        shotfilm: launch,
      },
    },
    null,
    2,
  )
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
  })
}

async function copyDefaultSounds(dataDir) {
  const target = path.join(dataDir, 'static', 'sounds')
  const copying = path.join(dataDir, '.copying-sounds')
  if (fs.existsSync(target) && !fs.existsSync(copying)) return
  const source = app.isPackaged
    ? path.join(process.resourcesPath, 'default-static', 'sounds')
    : path.resolve(__dirname, '..', 'backend', 'static', 'sounds')
  if (!fs.existsSync(source)) return
  await fs.promises.writeFile(copying, '')
  await fs.promises.cp(source, target, { recursive: true, force: false })
  await fs.promises.unlink(copying)
}

function backendLaunch() {
  if (app.isPackaged) {
    return {
      command: path.join(process.resourcesPath, 'backend', 'ShotFilmBackend.exe'),
      args: [],
      cwd: path.join(process.resourcesPath, 'backend'),
    }
  }
  const backendDir = path.resolve(__dirname, '..', 'backend')
  const packaged = path.join(backendDir, 'dist', 'ShotFilmBackend', 'ShotFilmBackend.exe')
  if (fs.existsSync(packaged) && process.env.SHOTFILM_DEV_BACKEND !== 'python') {
    return { command: packaged, args: [], cwd: path.dirname(packaged) }
  }
  return {
    command: path.join(backendDir, '.venv', 'Scripts', 'python.exe'),
    args: [path.join(backendDir, 'desktop_entry.py')],
    cwd: backendDir,
  }
}

async function waitForBackend(url, child, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    if (backendProcess !== child || cleanupStarted) throw new Error('本地服务已停止')
    try {
      const response = await fetch(`${url}/api/v1/health`, {
        redirect: 'error', signal: AbortSignal.timeout(650),
      })
      await response.body?.cancel()
      if (response.ok) return
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error?.message || String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  throw new Error(`本地服务启动超时：${lastError}`)
}

function scheduleLocalBackendRestart(delayMs = 800) {
  if (backendStopping || cleanupStarted || backendRestartTimer) return
  backendRestartTimer = setTimeout(async () => {
    backendRestartTimer = null
    if (backendStopping || cleanupStarted) return
    try {
      await ensureLocalBackend()
    } catch {
      scheduleLocalBackendRestart(Math.min(delayMs * 2, 5000))
    }
  }, delayMs)
}

function ensureLocalBackend() {
  if (!backendReady) {
    backendReady = startLocalBackend().catch((error) => {
      backendReady = null
      // 进程未能创建时也要让「查看日志」有可用的诊断记录。
      if (!cleanupStarted) {
        try {
          const dir = path.join(app.getPath('userData'), 'logs')
          fs.mkdirSync(dir, { recursive: true })
          fs.appendFileSync(path.join(dir, 'backend.log'), `[${new Date().toISOString()}] ${error.message}\n`)
        } catch {}
      }
      throw error
    })
  }
  return backendReady
}

async function startLocalBackend() {
  const dataDir = app.getPath('userData')
  fs.mkdirSync(dataDir, { recursive: true })
  gemini ??= new DesktopGemini(dataDir)
  // 用户关掉设置页后，登录和会话失效仍需同步到本机模型目录。
  gemini.onSessionChange = () => {
    if (!localApiUrl || backendStopping) return
    void fetch(localApiUrl + '/api/v1/models/desktop-gemini', {
      method: 'POST', signal: AbortSignal.timeout(5000), redirect: 'error',
      headers: { Authorization: 'Bearer ' + localSessionToken, 'Content-Type': 'application/json' },
      body: '{"action":"status"}',
    }).then(response => {
      if (response.ok && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('gemini:session')
    }).catch(() => {})
  }
  await gemini.start().catch(() => console.warn('Gemini 内置服务暂不可用'))
  const mcpKey = mcpApiKey()

  const port = localApiUrl ? new URL(localApiUrl).port : await findFreePort()
  if (backendStopping || cleanupStarted) throw new Error('正在关闭 ShotFilm')
  localApiUrl = `http://127.0.0.1:${port}`
  const launch = backendLaunch()
  if (!fs.existsSync(launch.command)) {
    throw new Error(`缺少内置后端：${launch.command}`)
  }

  const logDir = path.join(dataDir, 'logs')
  fs.mkdirSync(logDir, { recursive: true })
  const log = fs.createWriteStream(path.join(logDir, 'backend.log'), { flags: 'a' })
  log.write(`\n[${new Date().toISOString()}] starting ${launch.command}\n`)

  const env = {
    ...process.env,
    SHOTFILM_DATA_DIR: dataDir,
    DATABASE_URL: `sqlite+aiosqlite:///${path.join(dataDir, 'shotfilm.db').replaceAll('\\', '/')}`,
    STATIC_DIR: path.join(dataDir, 'static'),
    SECRET_KEY: desktopSecret(),
    DESKTOP_MODE: 'true',
    GEMINI_DESKTOP_PORT: String(gemini.server?.address()?.port || 0),
    GEMINI_DESKTOP_TOKEN: gemini.secret,
    DESKTOP_SESSION_TOKEN: localSessionToken,
    DEBUG: 'false',
    HOST: '127.0.0.1',
    PORT: String(port),
    APP_VERSION: app.getVersion(),
    PUBLIC_BASE_URL: localApiUrl,
    SERVE_FRONTEND: 'false',
    SERVE_ADMIN: 'false',
    DESKTOP_ADMIN_EMAIL: 'admin',
    MCP_API_KEY: mcpKey,
    MCP_USER_EMAIL: 'admin',
    TASK_RUNTIME_MAX_CONCURRENCY: '4',
    TASK_USER_MAX_CONCURRENCY: '4',
    TASK_POLL_MAX_CONCURRENCY: '4',
    PYTHONUTF8: '1',
  }
  if (app.isPackaged) {
    env.FFMPEG_PATH = path.join(process.resourcesPath, 'bin', 'ffmpeg.exe')
    env.FFPROBE_PATH = path.join(process.resourcesPath, 'bin', 'ffprobe.exe')
    env.FRONTEND_DIST ||= path.join(process.resourcesPath, 'app')
    env.SHOTFILM_BUNDLED_CODEX = path.join(process.resourcesPath, 'codex', 'bin', 'codex.exe')
  }

  const child = spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  backendProcess = child
  let ready = false
  child.stdout.pipe(log, { end: false })
  child.stderr.pipe(log, { end: false })
  child.once('error', (error) => log.write(`backend error: ${error.message}\n`))
  child.once('close', (code) => {
    log.end(`[${new Date().toISOString()}] backend exited code=${code}\n`)
    if (backendProcess !== child) return
    backendProcess = null
    if (ready) {
      backendReady = null
      scheduleLocalBackendRestart()
    }
  })

  try {
    await Promise.all([waitForBackend(localApiUrl, child), copyDefaultSounds(dataDir)])
    if (backendProcess !== child || cleanupStarted) throw new Error('本地服务已停止')
    writeMcpConfig(localApiUrl, mcpKey)
    agent.setSession({ apiBase: localApiUrl, token: localSessionToken })
    agent.start()
    ready = true
  } catch (error) {
    if (backendProcess === child) {
      log.write(`[${new Date().toISOString()}] ${error.message}\n`)
      backendProcess = null
      child.kill()
    }
    throw error
  }
}

async function stopLocalBackend() {
  backendStopping = true
  if (backendRestartTimer) {
    clearTimeout(backendRestartTimer)
    backendRestartTimer = null
  }
  if (!backendProcess || backendProcess.killed) return
  const child = backendProcess
  backendProcess = null
  child.kill()
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ])
  if (!child.killed) child.kill('SIGKILL')
}

function launchUpdateInstaller(installerPath) {
  if (!installerPath || !fs.existsSync(installerPath)) {
    throw new Error('下载的安装包不存在')
  }
  const installDirectory = path.dirname(app.getPath('exe'))
  return new Promise((resolve, reject) => {
    const child = spawn(
      installerPath,
      ['--updated', '--force-run', '/S', `/D=${installDirectory}`],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    )
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

async function canCloseWorkspace(win) {
  if (!win || win.isDestroyed() || win.webContents.isCrashed() || win.webContents.isLoadingMainFrame()) return true
  const requestId = crypto.randomUUID()
  const saved = await new Promise((resolve) => {
    const timer = setTimeout(() => finish(false), 8000)
    function finish(ok) {
      clearTimeout(timer)
      ipcMain.removeListener('workspace:saved', receive)
      resolve(ok)
    }
    function receive(event, id, ok) {
      if (event.sender === win.webContents && id === requestId) finish(ok === true)
    }
    ipcMain.on('workspace:saved', receive)
    win.webContents.send('workspace:save', requestId)
  })
  if (saved || win.isDestroyed()) return true
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning', message: '仍有修改未确认保存',
    detail: '返回编辑可以检查保存状态。直接退出可能丢失最后的修改。',
    buttons: ['返回编辑', '仍然退出'], defaultId: 0, cancelId: 0,
  })
  return response === 1
}

async function requestAppShutdown(installUpdate = false, installerPath = '') {
  if (cleanupStarted || checkingEdits) return
  checkingEdits = true
  const canClose = await canCloseWorkspace(mainWindow).finally(() => { checkingEdits = false })
  if (!canClose) return
  cleanupStarted = true
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide()
  void Promise.allSettled([agent.stop(), stopLocalBackend(), gemini?.stop()]).then(async () => {
    cleanupComplete = true
    if (!installUpdate) {
      app.quit()
      return
    }
    try {
      await launchUpdateInstaller(installerPath)
      app.quit()
    } catch (error) {
      cleanupComplete = false
      cleanupStarted = false
      backendStopping = false
      backendReady = null
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show()
      void ensureLocalBackend().catch(() => scheduleLocalBackendRestart())
      appendUpdateLog(
        app.getPath('userData'),
        `启动更新安装器失败：${error?.stack || error}`,
      )
      dialog.showErrorBox('安装更新失败', String(error?.message || error))
    }
  })
}

function sendComfyLog(line) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('comfy:log', line)
  }
}

const agent = new ComfyAgent(sendComfyLog)

function appRoot() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'app')
    : path.resolve(__dirname, '..', 'frontend', 'dist')
}

function registerAppProtocol() {
  protocol.handle('shotfilm', (request) => {
    const url = new URL(request.url)
    if (url.host !== 'app') return new Response('Not found', { status: 404 })
    const root = appRoot()
    const requested = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
    const filePath = path.resolve(root, `.${requested}`)
    if (!filePath.startsWith(path.resolve(root) + path.sep) && filePath !== path.join(root, 'index.html')) {
      return new Response('Not found', { status: 404 })
    }
    return net.fetch(pathToFileURL(filePath).toString())
  })
}

function isAppPage(href) {
  const url = new URL(href)
  if (url.protocol === 'shotfilm:') {
    return url.host === 'app' && (url.pathname === '/index.html' || url.pathname === '/')
  }
  return devUrl && ['localhost', '127.0.0.1'].includes(url.hostname)
    && url.origin === new URL(devUrl).origin
}

async function createWindow() {
  const { width, height } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workAreaSize
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'icon.ico')
    : path.join(__dirname, 'build', 'icon.ico')
  mainWindow = new BrowserWindow({
    width: Math.min(width, 1536),
    height: Math.min(height, 1024),
    minWidth: Math.min(width, 980),
    minHeight: Math.min(height, 680),
    title: 'ShotFilm',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#09090b',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  })
  mainWindow.setMenuBarVisibility(false)
  mainWindow.on('close', (event) => {
    if (cleanupComplete) return
    event.preventDefault()
    void requestAppShutdown()
  })
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    if (cleanupComplete) event.preventDefault()
  })
  if (process.env.SHOTFILM_TEST_MODE === 'true') {
    mainWindow.on('page-title-updated', (event) => {
      event.preventDefault()
      mainWindow.setTitle('ShotFilm - TEST')
    })
  }
  mainWindow.once('ready-to-show', () => {
    if (!cleanupStarted && !mainWindow.isDestroyed()) mainWindow.show()
  })
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAppPage(url)) event.preventDefault()
  })

  await mainWindow.loadURL(devUrl || 'shotfilm://app/index.html')
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return
  if (app.isPackaged && !userDataOverride && process.env.SHOTFILM_TEST_MODE !== 'true') {
    app.setAsDefaultProtocolClient('shotfilm-link')
  }
  loadSettings()
  updater = new DesktopUpdater({
    app,
    autoUpdater,
    dialog,
    getWindow: () => mainWindow,
    settings,
    saveSettings,
    requestInstall: (installerPath) => requestAppShutdown(true, installerPath),
    logger: (message) => appendUpdateLog(app.getPath('userData'), message),
    notify: (state) => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      mainWindow.webContents.send('updates:event', state)
    },
  })
  registerAppProtocol()

  function requireWorkspaceWindow(event) {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
        || event.senderFrame !== event.sender.mainFrame || !isAppPage(event.senderFrame.url)) {
      throw new Error('无效的工作区窗口')
    }
  }
  ipcMain.handle('models:take-link', event => {
    requireWorkspaceWindow(event)
    const code = pendingModelLink
    pendingModelLink = ''
    return code
  })
  ipcMain.handle('gemini:close-login', event => {
    requireWorkspaceWindow(event)
    return gemini?.closeLoginWindow() ?? false
  })
  ipcMain.handle('workspace:open', async (event) => {
    requireWorkspaceWindow(event)
    await ensureLocalBackend()
    return { apiBase: localApiUrl, token: localSessionToken, version: app.getVersion() }
  })
  ipcMain.handle('workspace:logs', () => shell.openPath(path.join(app.getPath('userData'), 'logs')))
  ipcMain.handle('workspace:data', () => shell.openPath(app.getPath('userData')))
  ipcMain.handle('mcp:get-info', () => mcpInfo())
  ipcMain.handle('mcp:copy-config', (_event, format) => {
    clipboard.writeText(mcpConfigText(format === 'codex' ? 'codex' : 'json'))
    return true
  })
  ipcMain.handle('app:get-version', () => app.getVersion())
  ipcMain.handle('files:save-download', (event, request) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('无效的下载窗口')
    return saveDownload(request, {
      dialog, net, shell, window: mainWindow, downloadsDir: app.getPath('downloads'),
    })
  })
  ipcMain.handle('updates:get-config', () => updater.config())
  ipcMain.handle('updates:get-state', () => updater.snapshot())
  ipcMain.handle('updates:set-feed-url', (_event, value) => updater.saveFeedUrl(value))
  ipcMain.handle('updates:check', () => updater.check({ manual: true }))
  ipcMain.handle('updates:download', () => updater.download())
  ipcMain.handle('updates:install', () => updater.installDownloaded())
  updater.init()
  // 窗口与服务并行启动。失败时由工作区展示重试按钮，保留当前窗口。
  void ensureLocalBackend().catch(() => {})
  try {
    await createWindow()
  } catch (error) {
    if (cleanupStarted) return
    dialog.showErrorBox('ShotFilm 启动失败', String(error?.message || error))
    app.quit()
    return
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', (event) => {
  if (cleanupComplete) return
  event.preventDefault()
  requestAppShutdown()
})
