import { _electron as electron } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const executablePath = process.env.SHOTFILM_APP_EXE
  ? path.resolve(process.env.SHOTFILM_APP_EXE)
  : path.resolve(process.cwd(), '..', 'desktop', 'release', 'win-unpacked', 'ShotFilm.exe')
const output = path.resolve(process.cwd(), 'test-results')
fs.mkdirSync(output, { recursive: true })
const profile = fs.mkdtempSync(path.join(output, 'desktop-smoke-'))
const text = '关闭前的最后一次画布修改'
let previousToken = ''
let projectId = ''

async function checkWorkshop(page) {
  const draft = '最后一次编辑也要保存。'
  await page.locator('button:visible[title*="添加节点 (Tab)"]').first().click()
  await page.getByText('影视创作', { exact: true }).first().hover()
  await page.getByText('剧本工坊', { exact: true }).last().click()
  await page.getByRole('button', { name: '创建并打开' }).click()
  const drawer = page.locator('iframe[title="剧本工坊"]')
  const frame = drawer.contentFrame()
  await frame.getByRole('button', { name: '粘贴或上传剧本' }).click()
  const field = frame.getByPlaceholder(/把小说或剧本原文粘贴/)
  await field.fill(draft)
  await page.getByRole('button', { name: '关闭剧本工坊' }).click()
  await drawer.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: '打开剧本', exact: true }).first().click()
  await field.waitFor()
  assert.equal(await field.inputValue(), draft)
  await field.fill(draft + '再补一句。')
  await page.getByRole('button', { name: '在工作台打开' }).click()
  const editor = page.getByPlaceholder(/把小说或剧本原文粘贴/)
  await editor.waitFor()
  assert.equal(await editor.inputValue(), draft + '再补一句。')
}

async function run(first) {
  const start = Date.now()
  const app = await electron.launch({
    executablePath,
    env: { ...process.env, SHOTFILM_USER_DATA_DIR: profile },
  })
  const pid = await app.evaluate(() => process.pid)
  const errors = []
  try {
    const page = await app.firstWindow({ timeout: 15000 })
    const windowMs = Date.now() - start
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', request => {
      if (/\/auth\/(login|register)(\?|$)/.test(request.url())) errors.push('Unexpected account flow')
    })
    await page.locator('.sh-header').waitFor({ timeout: 60000 })
    await page.getByRole('button', { name: /新建空白画布/ }).first().waitFor()
    assert.match(page.url(), /^shotfilm:\/\/app\/index\.html#\/projects/)
    assert.equal(await page.locator('.sf-login, .sf-desktop-setup').count(), 0)
    const { apiBase, token, version } = await page.evaluate(() => window.shotfilmDesktop.getLocalSession())
    assert.match(apiBase, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(await page.evaluate(() => localStorage.getItem('sf_token')), null)
    assert.ok(token && token !== previousToken)
    const me = credential => fetch(apiBase + '/api/v1/auth/me', {
      headers: credential ? { Authorization: 'Bearer ' + credential } : {},
    })
    assert.equal((await me(previousToken)).status, 401)
    assert.equal((await me(token)).status, 200)
    previousToken = token
    console.log({ first, version, windowMs, readyMs: Date.now() - start })

    if (first) {
      const status = await fetch(apiBase + '/api/v1/models/gemini-link/status', {
        headers: { Authorization: 'Bearer ' + token },
      })
      assert.equal(status.status, 200)
      assert.deepEqual((await status.json()).accounts, [])
      // 模拟浏览器唤起已打开的应用，只核对账号，不授权、不开真实网页任务。
      const linkActions = []
      await page.route('**/models/gemini-link/*', async route => {
        const action = new URL(route.request().url()).pathname.split('/').pop()
        if (action === 'status') return route.continue()
        linkActions.push(action)
        await route.fulfill({ json: { account: 'desktop-smoke@example.org' } })
      })
      await app.evaluate(({ app }) => app.emit('second-instance', {}, ['ShotFilm.exe', 'shotfilm-link://connect/ABCDEF234567ABCD']))
      await page.getByText('desktop-smoke@example.org', { exact: true }).waitFor()
      assert.deepEqual(linkActions, ['inspect'])
      await page.getByRole('button', { name: '关闭设置' }).click()
      await page.locator('.sh-set-x').waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: '本机工作区' }).click()
      await page.getByText('打开数据目录', { exact: true }).waitFor()
      assert.equal(await page.getByText('退出登录', { exact: true }).count(), 0)
      await page.locator('.sh-set-nav').getByText('高级', { exact: true }).click()
      await page.getByRole('tab', { name: '内置提示词' }).click()
      const editor = page.locator('textarea.sh-set-textarea')
      await editor.waitFor()
      const original = await editor.inputValue()
      assert.ok(original.trim().length >= 20)
      await editor.fill(original + '\n[desktop-smoke]')
      await page.getByRole('button', { name: '保存提示词', exact: true }).click()
      await page.getByText('内置提示词已保存，新任务立即生效').waitFor()
      assert.ok((await editor.inputValue()).endsWith('[desktop-smoke]'))
      await page.getByRole('button', { name: '恢复官方版本', exact: true }).click()
      await page.getByRole('button', { name: '恢复', exact: true }).click()
      await page.getByText('已恢复官方提示词').waitFor()
      assert.equal(await editor.inputValue(), original)
      await page.getByRole('button', { name: '关闭设置' }).click()

      await page.getByRole('button', { name: /新建空白画布/ }).first().click()
      await page.locator('.sf-canvas-start').waitFor()
      projectId = page.url().split('/projects/')[1].split('/')[0]
      const skip = page.getByRole('button', { name: '跳过', exact: true })
      if (await skip.isVisible()) await skip.click()
      await page.evaluate(value => {
        const data = new DataTransfer()
        data.setData('text/plain', value)
        document.body.dispatchEvent(new ClipboardEvent('paste', {
          bubbles: true, cancelable: true, clipboardData: data,
        }))
      }, text)
      await page.locator('.beef-canvas-node').first().waitFor()
      // 不等待自动保存的防抖计时器，直接点窗口关闭。
      const closed = page.waitForEvent('close')
      await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].close() })
      await closed
    } else {
      await page.locator('[data-project-id="' + projectId + '"]').click()
      await page.locator('.beef-canvas-node').first().waitFor()
      assert.equal(await page.locator('.beef-canvas-node textarea').first().inputValue(), text)
      await page.reload()
      await page.locator('.beef-canvas-node').first().waitFor()
      assert.equal(await page.locator('.sf-login').count(), 0)
      await page.screenshot({ path: path.join(output, 'desktop-packaged-smoke.png') })
      await checkWorkshop(page)
    }
    assert.deepEqual(errors, [])
  } catch (error) {
    const page = app.windows()[0]
    if (page && !page.isClosed()) await page.screenshot({ path: path.join(output, 'desktop-failure.png') })
    throw error
  } finally {
    await app.close()
  }
  if (process.platform === 'win32') {
    const child = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_Process -Filter "Name=\'ShotFilmBackend.exe\' AND ParentProcessId=' + pid + '" | Select-Object -ExpandProperty ProcessId',
    ], { encoding: 'utf8', windowsHide: true }).trim()
    assert.equal(child, '', 'Backend is still running after window close')
  }
}

await run(true)
await run(false)
if (path.dirname(profile) === output && path.basename(profile).startsWith('desktop-smoke-')) {
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
}
