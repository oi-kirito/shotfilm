const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const path = require('node:path')
const { pipeline } = require('node:stream/promises')

const DEFAULT_UPDATE_FEED_URL = ''
const UPDATE_CACHE_DIR = 'shotfilm-desktop-updater'
const DOWNLOAD_STALL_MS = 45_000
const DOWNLOAD_RETRIES = 3

function versionParts(value) {
  const match = String(value || '')
    .trim()
    .replace(/^v/i, '')
    .match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/)
  if (!match) return null
  return {
    numbers: match.slice(1, 4).map(Number),
    prerelease: match[4] || '',
  }
}

function isNewerVersion(candidate, current) {
  const next = versionParts(candidate)
  const now = versionParts(current)
  if (!next || !now) return false
  for (let index = 0; index < 3; index += 1) {
    if (next.numbers[index] !== now.numbers[index]) {
      return next.numbers[index] > now.numbers[index]
    }
  }
  if (!next.prerelease !== !now.prerelease) return !next.prerelease
  return next.prerelease.localeCompare(now.prerelease, undefined, { numeric: true }) > 0
}

function normalizeFeedUrl(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('更新地址格式不正确')
  }
  const local =
    parsed.protocol === 'http:' &&
    ['127.0.0.1', 'localhost'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !local) {
    throw new Error('更新地址必须使用 HTTPS')
  }
  if (!parsed.pathname.endsWith('/')) parsed.pathname += '/'
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString()
}

function releaseNotesText(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item?.note || item || '').trim())
      .filter(Boolean)
      .join('\n')
  }
  return String(value || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .trim()
}

function getDownloadRequest(url, options, callback) {
  const client = new URL(url).protocol === 'http:' ? http : https
  return client.get(url, options, callback)
}

class DesktopUpdater {
  constructor({
    app,
    autoUpdater,
    dialog,
    getWindow,
    settings,
    saveSettings,
    requestInstall,
    logger = () => {},
    notify = () => {},
    requestImpl = getDownloadRequest,
    updateCacheDir = '',
    retryDelayMs = 1_000,
  }) {
    this.app = app
    this.autoUpdater = autoUpdater
    this.dialog = dialog
    this.getWindow = getWindow
    this.settings = settings
    this.saveSettings = saveSettings
    this.requestInstall = requestInstall
    this.logger = logger
    this.notify = notify
    this.requestImpl = requestImpl
    this.updateCacheDir =
      updateCacheDir ||
      path.join(process.env.LOCALAPPDATA || app.getPath('cache'), UPDATE_CACHE_DIR)
    this.retryDelayMs = retryDelayMs
    this.checking = false
    this.manualCheck = false
    this.downloading = false
    this.release = null
    this.state = { status: 'idle' }
  }

  init() {
    this.autoUpdater.autoDownload = false
    this.autoUpdater.autoInstallOnAppQuit = false
    if (!this.app.isPackaged && process.env.SHOTFILM_ALLOW_DEV_UPDATE === '1') {
      this.autoUpdater.forceDevUpdateConfig = true
    }
    this.autoUpdater.on('update-available', (info) => {
      if (process.env.SHOTFILM_ALLOW_DEV_UPDATE === '1') {
        this.logger(`开发更新检查：发现 ${info?.version || '未知版本'}`)
      }
      void this.handleAvailable(info)
    })
    this.autoUpdater.on('update-not-available', (info) => {
      if (process.env.SHOTFILM_ALLOW_DEV_UPDATE === '1') {
        this.logger(`开发更新检查：未发现更新 ${info?.version || ''}`)
      }
      this.setWindowProgress(-1)
      if (!this.manualCheck) return
      void this.showMessage({
        type: 'info',
        title: '已是最新版本',
        message: `当前版本 ${this.app.getVersion()} 已是最新版本`,
        buttons: ['知道了'],
      })
    })
    this.autoUpdater.on('error', (error) => {
      this.checking = false
      this.logger(`更新失败：${error?.stack || error}`)
      this.setWindowProgress(-1)
      if (this.release?.version) {
        this.setState({
          status: 'error',
          version: this.release.version,
          message: String(error?.message || error || '更新失败'),
        })
      }
      if (this.manualCheck) void this.showUpdateError(error)
    })
  }

  setState(state) {
    this.state = state
    this.notify({ ...state })
  }

  snapshot() {
    return { ...this.state }
  }

  feedUrl() {
    const configured = String(
      this.settings.updateFeedUrl ||
        process.env.SHOTFILM_UPDATE_FEED_URL ||
        DEFAULT_UPDATE_FEED_URL,
    ).trim()
    if (!configured) return ''
    try {
      return normalizeFeedUrl(configured)
    } catch {
      return ''
    }
  }

  config() {
    return {
      currentVersion: this.app.getVersion(),
      feedUrl: this.feedUrl(),
      enabled: Boolean(this.feedUrl()),
      packaged: this.app.isPackaged,
    }
  }

  saveFeedUrl(value) {
    const normalized = normalizeFeedUrl(value)
    this.settings.updateFeedUrl = normalized
    this.settings.skippedUpdateVersion = ''
    this.settings.updateSnoozeUntil = 0
    this.saveSettings()
    this.applyFeedUrl()
    return this.config()
  }

  applyFeedUrl() {
    const url = this.feedUrl()
    if (!url) return false
    this.autoUpdater.setFeedURL({ provider: 'generic', url })
    return true
  }

  async check({ manual = false } = {}) {
    if (this.checking || this.downloading) {
      return { status: 'busy' }
    }
    if (!this.feedUrl()) {
      if (manual) {
        await this.showMessage({
          type: 'info',
          title: '尚未配置更新源',
          message: '请先在设置中填写包含 latest.yml 的 HTTPS 更新目录。',
          buttons: ['知道了'],
        })
      }
      return { status: 'not_configured' }
    }
    if (!this.app.isPackaged && process.env.SHOTFILM_ALLOW_DEV_UPDATE !== '1') {
      if (manual) {
        await this.showMessage({
          type: 'info',
          title: '开发模式不检查更新',
          message: '请在安装版中检查更新。',
          buttons: ['知道了'],
        })
      }
      return { status: 'development' }
    }

    this.checking = true
    this.manualCheck = manual
    try {
      this.applyFeedUrl()
      await this.withTimeout(this.autoUpdater.checkForUpdates(), 20_000)
      return { status: 'requested' }
    } catch (error) {
      this.logger(`检查更新失败：${error?.stack || error}`)
      if (manual) await this.showUpdateError(error)
      return { status: 'error' }
    } finally {
      this.checking = false
    }
  }

  async handleAvailable(info) {
    this.checking = false
    const version = String(info?.version || '').trim()
    if (!version || !isNewerVersion(version, this.app.getVersion())) return
    const notes = releaseNotesText(info?.releaseNotes)
    const files = Array.isArray(info?.files) ? info.files : []
    const file =
      files.find((item) => /\.exe(?:\?|$)/i.test(String(item?.url || ''))) ||
      files[0]
    const installer =
      file?.url && file?.sha512
        ? {
            url: new URL(String(file.url), this.feedUrl()).toString(),
            sha512: String(file.sha512),
            size: Number(file.size) || 0,
          }
        : null
    this.release = { version, notes, installer }
    this.setState({ status: 'available', version, notes })
  }

  async download() {
    if (this.downloading || !this.release?.version) return
    this.downloading = true
    this.setState({
      status: 'downloading',
      version: this.release?.version || '',
      percent: 0,
    })
    this.logger('开始下载桌面更新')
    let lastError = null
    for (let attempt = 1; attempt <= DOWNLOAD_RETRIES; attempt += 1) {
      try {
        const downloadedFile = await this.downloadInstaller(this.release.installer)
        this.downloading = false
        this.setWindowProgress(-1)
        this.handleDownloaded({
          version: this.release.version,
          downloadedFile,
        })
        return
      } catch (error) {
        lastError = error
        if (!this.isRetryableDownloadError(error) || attempt === DOWNLOAD_RETRIES) break
        this.logger(`下载中断，第 ${attempt + 1} 次重试：${error?.message || error}`)
        this.setState({
          status: 'downloading',
          version: this.release?.version || '',
          percent: Number(this.state.percent) || 0,
        })
        if (this.retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs))
        }
      }
    }
    this.downloading = false
    this.setWindowProgress(-1)
    this.logger(`下载更新失败：${lastError?.stack || lastError}`)
    this.setState({
      status: 'error',
      version: this.release?.version || '',
      message: String(lastError?.message || lastError || '下载更新失败'),
    })
  }

  async downloadInstaller(installer) {
    if (!installer?.url || !installer?.sha512) {
      throw new Error('更新清单缺少安装包地址或校验值')
    }
    if (typeof this.requestImpl !== 'function') {
      throw new Error('当前环境不支持直接下载更新')
    }

    fs.mkdirSync(this.updateCacheDir, { recursive: true })
    const destination = path.join(this.updateCacheDir, 'installer.exe')
    const temporary = path.join(this.updateCacheDir, 'installer.download')
    await fs.promises.rm(temporary, { force: true })

    const response = await new Promise((resolve, reject) => {
      const request = this.requestImpl(
        installer.url,
        {
          headers: {
            'Cache-Control': 'no-cache',
            'User-Agent': 'ShotFilm-Updater',
          },
        },
        resolve,
      )
      request.once('error', reject)
      request.setTimeout(DOWNLOAD_STALL_MS, () => {
        request.destroy(new Error('更新下载长时间无数据，正在重连'))
      })
    })
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.resume()
      throw new Error(`安装包下载失败：HTTP ${response.statusCode || '未知'}`)
    }

    const total =
      Number(response.headers['content-length']) || Number(installer.size) || 0
    let received = 0
    let percent = -1
    const hash = crypto.createHash('sha512')
    response.on('data', (chunk) => {
      hash.update(chunk)
      received += chunk.length
      const nextPercent = total
        ? Math.min(100, Math.floor((received / total) * 100))
        : Number(this.state.percent) || 0
      if (nextPercent === percent) return
      percent = nextPercent
      this.setWindowProgress(nextPercent / 100)
      this.setState({
        status: 'downloading',
        version: this.release?.version || '',
        percent: nextPercent,
      })
    })
    await pipeline(response, fs.createWriteStream(temporary))

    const stat = await fs.promises.stat(temporary)
    if (installer.size > 0 && stat.size !== installer.size) {
      throw new Error(
        `安装包大小不一致：应为 ${installer.size} 字节，实际 ${stat.size} 字节`,
      )
    }
    const actualSha512 = hash.digest('base64')
    if (actualSha512 !== installer.sha512) {
      throw new Error('安装包 SHA512 校验失败，请重新下载')
    }
    await fs.promises.rm(destination, { force: true })
    await fs.promises.rename(temporary, destination)
    return destination
  }

  isRetryableDownloadError(error) {
    if (!error) return false
    const message = String(error.message || error)
    if (/aborted|abort|cancelled|canceled/i.test(message)) return true
    return /timed out|timeout|network|connection|socket|checksum|sha512|大小不一致|ECONN|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ERR_/i.test(
      message,
    )
  }

  handleDownloaded(info) {
    const version = String(info?.version || '').trim()
    this.release = {
      ...(this.release || {}),
      version,
      installerPath: String(info?.downloadedFile || ''),
    }
    this.setState({ status: 'downloaded', version })
  }

  installDownloaded() {
    if (this.state.status !== 'downloaded') return false
    this.requestInstall(this.release?.installerPath || '')
    return true
  }

  setWindowProgress(value) {
    const window = this.getWindow()
    if (!window || window.isDestroyed()) return
    window.setProgressBar(value)
  }

  showMessage(options) {
    const window = this.getWindow()
    return window && !window.isDestroyed()
      ? this.dialog.showMessageBox(window, options)
      : this.dialog.showMessageBox(options)
  }

  async showUpdateError(error) {
    await this.showMessage({
      type: 'error',
      title: '检查更新失败',
      message: '暂时无法获取更新',
      detail: String(error?.message || error || '请稍后再试'),
      buttons: ['知道了'],
      noLink: true,
    })
  }

  withTimeout(promise, timeoutMs) {
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('检查更新超时')), timeoutMs)
      timer.unref?.()
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
  }
}

function appendUpdateLog(userData, message) {
  try {
    const logDir = path.join(userData, 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    fs.appendFileSync(
      path.join(logDir, 'app.log'),
      `[${new Date().toISOString()}] ${String(message)}\n`,
      'utf8',
    )
  } catch {}
}

module.exports = {
  DEFAULT_UPDATE_FEED_URL,
  DesktopUpdater,
  appendUpdateLog,
  isNewerVersion,
  normalizeFeedUrl,
  releaseNotesText,
  versionParts,
}
