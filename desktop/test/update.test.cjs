const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Readable } = require('node:stream')

const {
  DEFAULT_UPDATE_FEED_URL,
  DesktopUpdater,
  isNewerVersion,
  normalizeFeedUrl,
  releaseNotesText,
  versionParts,
} = require('../updater.cjs')

test('detects numeric and prerelease upgrades', () => {
  assert.equal(isNewerVersion('0.1.1', '0.1.0'), true)
  assert.equal(isNewerVersion('v1.0.0', '0.9.9'), true)
  assert.equal(isNewerVersion('1.0.0', '1.0.0-beta.2'), true)
  assert.equal(isNewerVersion('1.0.0-beta.2', '1.0.0-beta.1'), true)
  assert.equal(isNewerVersion('0.1.0', '0.1.0'), false)
  assert.equal(isNewerVersion('0.1.0', '0.1.1'), false)
  assert.equal(isNewerVersion('bad', '0.1.0'), false)
})

test('parses versions and rejects malformed values', () => {
  assert.deepEqual(versionParts('v2.3.4-beta.1'), {
    numbers: [2, 3, 4],
    prerelease: 'beta.1',
  })
  assert.equal(versionParts('2.3'), null)
})

test('normalizes HTTPS feed directories', () => {
  assert.equal(
    normalizeFeedUrl('https://downloads.example.com/shotfilm/stable'),
    'https://downloads.example.com/shotfilm/stable/',
  )
  assert.equal(
    normalizeFeedUrl('http://127.0.0.1:8080/updates'),
    'http://127.0.0.1:8080/updates/',
  )
  assert.throws(() => normalizeFeedUrl('http://downloads.example.com/updates'), /HTTPS/)
  assert.throws(() => normalizeFeedUrl('not a url'), /格式/)
})

test('turns release notes into readable text', () => {
  assert.equal(
    releaseNotesText('<p>修复画布</p><br>新增更新检查'),
    '修复画布\n新增更新检查',
  )
  assert.equal(
    releaseNotesText([{ note: '第一项' }, { note: '第二项' }]),
    '第一项\n第二项',
  )
})

function requestForDownload(payload, { error = null, statusCode = 200 } = {}) {
  return (_url, _options, callback) => {
    const request = new EventEmitter()
    request.setTimeout = () => request
    request.destroy = (nextError) => request.emit('error', nextError)
    queueMicrotask(() => {
      if (error) {
        request.emit('error', error)
        return
      }
      const response = Readable.from(payload ? [payload] : [])
      response.statusCode = statusCode
      response.headers = { 'content-length': String(payload?.length || 0) }
      callback(response)
    })
    return request
  }
}

function updaterHarness({ responses = [], requestImpl, updateCacheDir = '' } = {}) {
  const autoUpdater = new EventEmitter()
  const settings = { updateFeedUrl: 'https://updates.example.com/stable/' }
  const installPaths = []
  let saveCalls = 0
  const events = []
  const updater = new DesktopUpdater({
    app: {
      getVersion: () => '0.1.0',
      isPackaged: true,
    },
    autoUpdater,
    dialog: {
      showMessageBox: async () => ({ response: responses.shift() ?? 1 }),
    },
    getWindow: () => null,
    settings,
    saveSettings: () => {
      saveCalls += 1
    },
    requestInstall: (installerPath) => installPaths.push(installerPath),
    notify: (state) => events.push(state),
    requestImpl,
    updateCacheDir,
    retryDelayMs: 0,
  })
  updater.init()
  return {
    autoUpdater,
    events,
    settings,
    updater,
    installPaths,
    saveCalls: () => saveCalls,
  }
}

test('shows an available update without downloading it automatically', async () => {
  const harness = updaterHarness()
  await harness.updater.handleAvailable({
    version: '0.1.1',
    releaseNotes: '<p>修复画布</p><br>优化更新',
  })

  assert.deepEqual(harness.updater.snapshot(), {
    status: 'available',
    version: '0.1.1',
    notes: '修复画布\n优化更新',
  })
  assert.deepEqual(harness.events.at(-1), harness.updater.snapshot())
})

test('downloads on request, verifies the installer, and installs after completion', async (t) => {
  const updateCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotfilm-update-'))
  t.after(() => fs.rmSync(updateCacheDir, { recursive: true, force: true }))
  const installer = Buffer.from('shotfilm update installer')
  const sha512 = crypto.createHash('sha512').update(installer).digest('base64')
  const harness = updaterHarness({
    requestImpl: requestForDownload(installer),
    updateCacheDir,
  })
  await harness.updater.handleAvailable({
    version: '0.1.1',
    files: [{ url: 'ShotFilm-Setup.exe', sha512, size: installer.length }],
  })

  await harness.updater.download()
  assert.deepEqual(harness.updater.snapshot(), {
    status: 'downloaded',
    version: '0.1.1',
  })
  const installerPath = path.join(updateCacheDir, 'installer.exe')
  assert.deepEqual(fs.readFileSync(installerPath), installer)
  assert.equal(harness.updater.installDownloaded(), true)
  assert.deepEqual(harness.installPaths, [installerPath])
})

test('does not install before the download is complete', () => {
  const harness = updaterHarness()
  assert.equal(harness.updater.installDownloaded(), false)
  assert.deepEqual(harness.installPaths, [])
})

test('keeps the release visible when downloading fails', async (t) => {
  const updateCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotfilm-update-'))
  t.after(() => fs.rmSync(updateCacheDir, { recursive: true, force: true }))
  const harness = updaterHarness({
    requestImpl: requestForDownload(null, { error: new Error('network down') }),
    updateCacheDir,
  })
  await harness.updater.handleAvailable({
    version: '0.1.1',
    files: [{ url: 'ShotFilm-Setup.exe', sha512: 'unused' }],
  })

  await harness.updater.download()
  assert.deepEqual(harness.updater.snapshot(), {
    status: 'error',
    version: '0.1.1',
    message: 'network down',
  })
  assert.deepEqual(harness.installPaths, [])
})

test('rejects an installer whose checksum does not match', async (t) => {
  const updateCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shotfilm-update-'))
  t.after(() => fs.rmSync(updateCacheDir, { recursive: true, force: true }))
  const installer = Buffer.from('corrupted installer')
  const harness = updaterHarness({
    requestImpl: requestForDownload(installer),
    updateCacheDir,
  })
  await harness.updater.handleAvailable({
    version: '0.1.1',
    files: [{ url: 'ShotFilm-Setup.exe', sha512: 'not-the-right-hash' }],
  })

  await harness.updater.download()
  assert.equal(harness.updater.snapshot().status, 'error')
  assert.match(harness.updater.snapshot().message, /SHA512/)
  assert.deepEqual(harness.installPaths, [])
})

test('uses the current settings object after it is loaded', () => {
  const harness = updaterHarness()
  harness.settings.updateFeedUrl = 'https://downloads.example.com/shotfilm/'
  assert.equal(harness.updater.config().feedUrl, 'https://downloads.example.com/shotfilm/')
})

test('uses the public release feed by default', () => {
  const harness = updaterHarness()
  harness.settings.updateFeedUrl = ''
  const previous = process.env.SHOTFILM_UPDATE_FEED_URL
  delete process.env.SHOTFILM_UPDATE_FEED_URL
  try {
    assert.equal(harness.updater.config().feedUrl, DEFAULT_UPDATE_FEED_URL)
  } finally {
    if (previous === undefined) delete process.env.SHOTFILM_UPDATE_FEED_URL
    else process.env.SHOTFILM_UPDATE_FEED_URL = previous
  }
})
