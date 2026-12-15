const { login, register, getToken } = require('../../utils/api');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

Page({
  data: {
    mode: 'login', // login | register
    email: '',
    password: '',
    nickname: '',
    submitting: false,
    errorMessage: '',
  },

  onLoad() {
    // 已经登录过就直接进首页（比如从别处退回登录页）
    if (getToken()) {
      wx.reLaunch({ url: '/pages/index/index' });
    }
  },

  handleToggleMode() {
    const next = this.data.mode === 'login' ? 'register' : 'login';
    this.setData({ mode: next, errorMessage: '' });
  },

  handleEmailInput(event) {
    this.setData({ email: event.detail.value, errorMessage: '' });
  },

  handlePasswordInput(event) {
    this.setData({ password: event.detail.value, errorMessage: '' });
  },

  handleNicknameInput(event) {
    this.setData({ nickname: event.detail.value, errorMessage: '' });
  },

  handleSubmit() {
    const isRegister = this.data.mode === 'register';
    const email = (this.data.email || '').trim();
    const password = this.data.password || '';

    if (!email) {
      this.setData({ errorMessage: isRegister ? '请输入邮箱' : '请输入邮箱或账号' });
      return;
    }
    // 注册时后端要求邮箱格式（EmailStr），先在这里拦一下，省一次往返
    if (isRegister && !EMAIL_RE.test(email)) {
      this.setData({ errorMessage: '邮箱格式不正确' });
      return;
    }
    if (!password) {
      this.setData({ errorMessage: '请输入密码' });
      return;
    }
    if (isRegister && password.length < 6) {
      this.setData({ errorMessage: '密码至少 6 位' });
      return;
    }

    this.setData({ submitting: true, errorMessage: '' });

    const task = isRegister
      ? register(email, password, (this.data.nickname || '').trim())
      : login(email, password);

    task
      .then(() => {
        this.setData({ submitting: false });
        wx.reLaunch({ url: '/pages/index/index' });
      })
      .catch((err) => {
        this.setData({
          submitting: false,
          errorMessage: (err && err.message) || (isRegister ? '注册没成功，稍后再试' : '登录没成功，稍后再试'),
        });
      });
  },
});
