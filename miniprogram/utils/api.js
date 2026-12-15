// 网络层：统一带上登录态、统一处理 401 与错误文案。
//
// 后端鉴权有两种：Authorization: Bearer <jwt> 和 X-Api-Key。小程序走前者，
// token 存在本地 storage，过期或被撤销时后端返回 401，这里直接踢回登录页。

const { API_BASE } = require('./config');

const TOKEN_KEY = 'sf_token';
const USER_KEY = 'sf_user';

function getToken() {
  return wx.getStorageSync(TOKEN_KEY) || '';
}

function getUser() {
  return wx.getStorageSync(USER_KEY) || null;
}

function saveAuth(payload) {
  wx.setStorageSync(TOKEN_KEY, payload.access_token);
  wx.setStorageSync(USER_KEY, payload.user || null);
}

function clearAuth() {
  wx.removeStorageSync(TOKEN_KEY);
  wx.removeStorageSync(USER_KEY);
}

function hasChinese(text) {
  return /[\u4e00-\u9fa5]/.test(String(text || ''));
}

// FastAPI 的参数校验错误（422）detail 是数组，msg 是英文（Field required / at most 100000 characters），
// 直接弹给用户看不懂，这里翻成人话
function validationText(list) {
  const first = list[0] || {};
  const msg = String(first.msg || '');
  if (hasChinese(msg)) {
    return msg;
  }
  if (/at most|too long|max_length/i.test(msg)) {
    return '内容太长了，删掉一些再试';
  }
  if (/at least|too short|min_length/i.test(msg)) {
    return '内容太短了，再多写一点';
  }
  if (/required|missing/i.test(msg)) {
    return '有必填的内容没填';
  }
  if (/less than|greater than/i.test(msg)) {
    return '填的数字超出范围了';
  }
  return '提交的内容格式不对，检查一下再试';
}

// 非 2xx 的响应 → 一句人话。后端给了中文原因就原样用；英文 / HTML / 空的按状态码兜底。
function errorMessage(statusCode, body) {
  const detail = body && typeof body === 'object' ? body.detail : null;
  if (typeof detail === 'string' && hasChinese(detail)) {
    return detail;
  }
  if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    const inner = detail.message || detail.msg;
    if (typeof inner === 'string' && inner) {
      return inner;
    }
  }
  if (Array.isArray(detail) && detail.length) {
    return validationText(detail);
  }
  if (statusCode === 403) {
    return '没有权限做这件事';
  }
  if (statusCode === 404) {
    return '要找的内容不存在，可能已经被删掉了';
  }
  if (statusCode === 409) {
    return '和当前状态冲突了，刷新一下再试';
  }
  if (statusCode === 413) {
    return '内容太大，传不上去';
  }
  if (statusCode === 422) {
    return '提交的内容格式不对，检查一下再试';
  }
  if (statusCode === 429) {
    return '操作太频繁了，稍等一下再试';
  }
  if (statusCode === 502 || statusCode === 503 || statusCode === 504) {
    return '服务器暂时连不上（' + statusCode + '），稍后再试';
  }
  if (statusCode >= 500) {
    return '服务器出错了（' + statusCode + '），稍后再试';
  }
  return '请求没成功（' + statusCode + '），稍后再试';
}

// 统一的错误对象形状：{ code, message }。code 为 -1 表示网络层失败，-2 超时，-3 域名没登记。
//
// timeout 可覆盖：默认 20 秒够普通读写，但「一句话写故事」「AI 优化单集」是同步等模型
// 出文，20 秒必挂 —— 那几处传 60000（小程序允许的上限，再长也设不上去）。
function request(options) {
  const token = getToken();
  const header = { 'Content-Type': 'application/json' };
  if (token) {
    header.Authorization = 'Bearer ' + token;
  }

  return new Promise(function (resolve, reject) {
    wx.request({
      url: API_BASE + options.path,
      method: options.method || 'GET',
      data: options.data || {},
      header: header,
      timeout: options.timeout || 20000,
      success: function (res) {
        const body = res.data || {};

        if (res.statusCode === 401 && !options.allowUnauthorized) {
          clearAuth();
          wx.reLaunch({ url: '/pages/login/login' });
          reject({ code: 401, message: '登录已失效，请重新登录' });
          return;
        }

        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(body);
          return;
        }

        reject({ code: res.statusCode, message: errorMessage(res.statusCode, body), detail: body.detail });
      },
      fail: function (err) {
        const msg = (err && err.errMsg) || '';
        if (msg.indexOf('timeout') >= 0) {
          reject({ code: -2, message: '等太久了，请求超时。再点一次试试。' });
          return;
        }
        if (msg.indexOf('domain list') >= 0) {
          // 开发阶段最常见：服务器地址没登记成合法域名，请求根本没发出去
          reject({
            code: -3,
            message: '服务器地址还没登记成合法域名。开发者工具里勾选「不校验合法域名」，或到小程序后台登记后再试。',
          });
          return;
        }
        reject({ code: -1, message: '连不上服务器，检查一下网络再试' });
      },
    });
  });
}

function login(email, password) {
  return request({
    path: '/auth/login',
    method: 'POST',
    data: { email: email, password: password },
    allowUnauthorized: true,
  }).then(function (payload) {
    saveAuth(payload);
    return payload;
  });
}

// 注册成功后后端直接返回 token（跟登录同一个 _token_payload），所以不用再登一次。
// 注意：后端 desktop_mode=False 时，注册出来的都是普通用户，不会拿到管理员权限。
function register(email, password, nickname) {
  return request({
    path: '/auth/register',
    method: 'POST',
    data: { email: email, password: password, nickname: nickname || null },
    allowUnauthorized: true,
  }).then(function (payload) {
    saveAuth(payload);
    return payload;
  });
}

module.exports = {
  request: request,
  login: login,
  register: register,
  getToken: getToken,
  getUser: getUser,
  clearAuth: clearAuth,
};
