// 后端地址配置
//
// 小程序要求 request 的域名必须是 HTTPS，并且提前在「微信公众平台 → 开发管理
// → 服务器域名」里登记为 request 合法域名。这里换成别的环境时，记得同步改后台。
// 注意：媒体资源（视频 / 图片）走 <video> 和 <image> 的 src，不受域名白名单限制。
const BASE_URL = 'https://shotfilm.example.com';

module.exports = {
  BASE_URL: BASE_URL,
  API_BASE: BASE_URL + '/api/v1',
};
