// 统一的失败提示。
//
// wx.showToast 的 icon=none 最多显示两行，后端给的原因稍长一点（比如「这一集还没有剧本正文，请先补上剧本」）
// 就会被截掉半句。这里短的用 toast，长的改用弹框，保证用户能把整句话读完。

const TOAST_MAX = 26;

function errorText(err, fallback) {
  const msg = (err && err.message) || '';
  return msg || fallback || '没成功，稍后再试';
}

function showError(err, fallback, title) {
  // 401 在网络层已经跳回登录页了，这里不再叠一个提示
  if (err && err.code === 401) {
    return;
  }
  const text = errorText(err, fallback);
  if (text.length <= TOAST_MAX) {
    wx.showToast({ title: text, icon: 'none' });
    return;
  }
  wx.showModal({
    title: title || '没成功',
    content: text,
    showCancel: false,
    confirmText: '知道了',
  });
}

module.exports = {
  errorText: errorText,
  showError: showError,
};
