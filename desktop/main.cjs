const { app, BrowserWindow, clipboard, dialog, ipcMain, net, protocol, shell } = require('electron')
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

const userDataOverride = String(process.env.SHOTFILM_USER_DATA_DIR || '').trim()
if (userDataOverride) app.setPath('userData', path.resolve(userDataOverride))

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
let settings = { serverAddress: '', updateFeedUrl: '' }
let cleanupStarted = false
let cleanupComplete = false
let backendProcess = null
let localApiUrl = ''
let backendStopping = false
let backendRestartTimer = null
let updater = null
const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) app.quit()
app.on('second-instance', () => {
  if (!mainWindow) return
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

function copyDefaultSounds(dataDir) {
  const target = path.join(dataDir, 'static', 'sounds')
  if (fs.existsSync(target)) return
  const source = app.isPackaged
    ? path.join(process.resourcesPath, 'default-static', 'sounds')
    : path.resolve(__dirname, '..', 'backend', 'static', 'sounds')
  if (!fs.existsSync(source)) return
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.cpSync(source, target, { recursive: true })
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

async function waitForBackend(url, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const response = await net.fetch(`${url}/api/v1/health`)
      if (response.ok) return
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error?.message || String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 350))
  }
  throw new Error(`本地服务启动超时：${lastError}`)
}

function scheduleLocalBackendRestart(port, log, delayMs = 800) {
  if (backendStopping || cleanupStarted || backendRestartTimer) return
  backendRestartTimer = setTimeout(async () => {
    backendRestartTimer = null
    if (backendStopping || cleanupStarted) return
    try {
      await startLocalBackend(port)
    } catch (error) {
      log.write(`[${new Date().toISOString()}] backend restart failed: ${error.message}\n`)
      scheduleLocalBackendRestart(port, log, Math.min(delayMs * 2, 5000))
    }
  }, delayMs)
}

async function startLocalBackend(preferredPort = 0) {
  const dataDir = app.getPath('userData')
  fs.mkdirSync(dataDir, { recursive: true })
  copyDefaultSounds(dataDir)
  const mcpKey = mcpApiKey()

  const port = preferredPort || await findFreePort()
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
  }

  const child = spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  backendProcess = child
  child.stdout.pipe(log, { end: false })
  child.stderr.pipe(log, { end: false })
  child.once('exit', (code) => {
    log.write(`[${new Date().toISOString()}] backend exited code=${code}\n`)
    if (backendProcess === child) backendProcess = null
    scheduleLocalBackendRestart(port, log)
  })

  try {
    await waitForBackend(localApiUrl)
    writeMcpConfig(localApiUrl, mcpKey)
  } catch (error) {
    log.write(`[${new Date().toISOString()}] ${error.message}\n`)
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

function requestAppShutdown(installUpdate = false, installerPath = '') {
  if (cleanupStarted) return
  cleanupStarted = true
  void Promise.allSettled([agent.stop(), stopLocalBackend()]).then(async () => {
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
    const root = appRoot()
    const requested = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
    const filePath = path.resolve(root, `.${requested}`)
    if (!filePath.startsWith(path.resolve(root) + path.sep) && filePath !== path.join(root, 'index.html')) {
      return new Response('Not found', { status: 404 })
    }
    return net.fetch(pathToFileURL(filePath).toString())
  })
}

async function createWindow() {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'icon.ico')
    : path.join(__dirname, 'build', 'icon.ico')
  mainWindow = new BrowserWindow({
    width: 1536,
    height: 1024,
    minWidth: 980,
    minHeight: 680,
    title: 'ShotFilm',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#f7f7f5',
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
  if (process.env.SHOTFILM_TEST_MODE === 'true') {
    mainWindow.on('page-title-updated', (event) => {
      event.preventDefault()
      mainWindow.setTitle('ShotFilm - TEST')
    })
  }
  mainWindow.once('ready-to-show', () => mainWindow.show())
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.SHOTFILM_DEV_URL
    const isDevNavigation = devUrl && new URL(url).origin === new URL(devUrl).origin
    if (!url.startsWith('shotfilm://app') && !url.startsWith('http://localhost:5173') && !isDevNavigation) {
      event.preventDefault()
    }
  })

  const devUrl = process.env.SHOTFILM_DEV_URL
  if (devUrl) await mainWindow.loadURL(devUrl)
  else await mainWindow.loadURL('shotfilm://app/index.html')
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return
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

  ipcMain.handle('settings:get-server', () => localApiUrl || settings.serverAddress || '')
  ipcMain.handle('settings:set-server', (_event, value) => {
    settings.serverAddress = String(value || '').trim()
    saveSettings()
  })
  ipcMain.handle('settings:read-legacy-providers', () => ({ found: false, providers: [], source: '' }))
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
  ipcMain.on('session:update', (_event, session) => {
    const apiBase = String(session?.apiBase || settings.serverAddress || '')
    const token = String(session?.token || '')
    agent.setSession({ apiBase, token })
    if (token) agent.start()
  })

  try {
    await startLocalBackend()
  } catch (error) {
    dialog.showErrorBox('ShotFilm 启动失败', String(error?.message || error))
    app.quit()
    return
  }

  await createWindow()
  agent.start()
  setTimeout(() => {
    void updater.check()
  }, 2500).unref?.()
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
