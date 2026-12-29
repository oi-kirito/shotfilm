export const DEFAULT_COMFY_ADDRESS = 'http://127.0.0.1:8188'

function locationOf(host: string) {
  if (host === 'localhost' || host === '0.0.0.0' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host)) return '本机'
  if (/^(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(host)
    || /^\[(?:f[cd]|fe[89ab])/.test(host) || host.endsWith('.local') || !/[.:]/.test(host)) return '局域网'
  return '云端'
}

/** 完整网址保留协议和代理前缀。简写的端口指向本机，内网地址默认使用 8188。 */
export function comfyAddress(input: string) {
  const invalid = (error: string) => ({ address: '', kind: '', error })
  let raw = input.trim()
  if (!raw) return invalid('请填写 ComfyUI 地址')
  if (/\s|\\/.test(raw)) return invalid('地址中不能有空格或反斜杠')
  if (/^\d+$/.test(raw)) raw = '127.0.0.1:' + raw
  const full = /^https?:\/\//i.test(raw)
  if (!full && raw.includes('://')) return invalid('请使用 HTTP 或 HTTPS 地址')
  const host = raw.replace(/^https?:\/\//i, '').split(/[/?#]/)[0]
  if (!host || host.endsWith(':')) return invalid('地址不完整，请检查主机名和端口')
  try {
    const url = new URL(full ? raw : 'http://' + raw)
    if (url.username || url.password) return invalid('请使用不含账号和密码的访问地址')
    if (url.port === '0') return invalid('端口范围为 1 至 65535')
    const kind = locationOf(url.hostname)
    if (!full) {
      if (url.port === '443' || (kind === '云端' && !/:\d+$/.test(host))) url.protocol = 'https:'
      else if (!/:\d+$/.test(host)) url.port = '8188'
    }
    if (url.hostname === '0.0.0.0' || (url.hostname === 'localhost' && url.protocol === 'http:')) url.hostname = '127.0.0.1'
    const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:(?:api\/)?(?:system_stats|queue|prompt|object_info)|index\.html)$/i, '')
    return { address: url.origin + path, kind, error: '' }
  } catch {
    return invalid('请检查地址和端口，例如 192.168.1.8:8188')
  }
}
