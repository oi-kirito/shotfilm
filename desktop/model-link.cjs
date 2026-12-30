// 浏览器只能带来一次性连接码，不能指定服务器、权限或本地操作。
function modelLinkCode(argv) {
  for (const arg of argv) {
    const match = /^shotfilm-link:\/\/connect\/([A-Z2-7]{16})\/?$/.exec(arg)
    if (match) return match[1]
  }
  return ''
}

module.exports = { modelLinkCode }
