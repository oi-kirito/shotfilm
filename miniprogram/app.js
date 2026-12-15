const { getToken } = require('./utils/api');

App({
  globalData: {
    appName: 'ShotFilm',
  },

  onLaunch: function () {
    // 没登录态就直接去登录页，省得首页先闪一下再报错
    if (!getToken()) {
      wx.reLaunch({ url: '/pages/login/login' });
    }
  },
});
