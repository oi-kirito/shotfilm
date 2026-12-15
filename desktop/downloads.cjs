const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')

async function saveDownload({ url, filename, token, apiBase }, { dialog, net, shell, window, downloadsDir }) {
  const source = new URL(url)
  if (!['http:', 'https:'].includes(source.protocol)) throw new Error('不支持的下载地址')
  const name = path.basename(String(filename || 'download')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
  const selected = await dialog.showSaveDialog(window, {
    title: '保存文件',
    defaultPath: path.join(downloadsDir, name),
  })
  if (selected.canceled || !selected.filePath) return { canceled: true }
  const dest = selected.filePath
  const temp = `${dest}.${crypto.randomUUID()}.part`
  try {
    const headers = {}
    if (token && apiBase && source.origin === new URL(apiBase).origin) {
      headers.Authorization = `Bearer ${token}`
    }
    const response = await net.fetch(source.href, { headers, cache: 'no-store' })
    if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}）`)
    if (!response.body) throw new Error('下载内容为空')
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temp, { flags: 'wx' }))
    if (fs.statSync(temp).size === 0) throw new Error('下载内容为空')
    await fs.promises.rename(temp, dest)
  } catch (error) {
    await fs.promises.rm(temp, { force: true })
    throw error
  }
  const result = await dialog.showMessageBox(window, {
    type: 'info', title: '保存完成', message: '文件已保存', detail: dest,
    buttons: ['打开所在文件夹', '关闭'], defaultId: 0, cancelId: 1,
  })
  if (result.response === 0) shell.showItemInFolder(dest)
  return { canceled: false, filePath: dest }
}

module.exports = { saveDownload }
