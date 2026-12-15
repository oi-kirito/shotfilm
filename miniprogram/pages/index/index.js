const { request, getUser, clearAuth } = require('../../utils/api');
const { mediaURL, clampPercent, timeAgo } = require('../../utils/format');
const { createPoller } = require('../../utils/poller');

const { showError } = require('../../utils/feedback');

// 卡片阶段：后端 comic_card.progress_step.label 已经是中文（待分析剧本 / 素材设定中 / 待拆分镜 / 出片中 / 已成片），
// 和网页版首页卡片同一口径，优先用它；老后端没有这个字段时按 stage 兜底。
// 注意后端的 stage 是 assets（复数），以前这里写的 asset 永远对不上，素材阶段一直显示「制作中」。
const STAGE_TEXT = {
  script: '待分析剧本',
  assets: '素材设定中',
  asset: '素材设定中',
  storyboard: '待拆分镜',
  video: '出片中',
};

// 一次拉多少个项目（后端上限 100；以前不传就是默认 30，第 31 个项目起在小程序里看不到）
const PAGE_LIMIT = 100;

function toProjectView(item) {
  const card = item.comic_card || {};
  const percent = clampPercent(card.progress);
  const title = item.title || '未命名项目';
  const episodes = card.episode_count || 0;
  const ready = card.fragment_ready || 0;
  const total = card.fragment_total || 0;

  return {
    id: item.id,
    title: title,
    initial: title.slice(0, 1),
    cover: mediaURL(item.cover_url),
    description: item.description || '',
    meta: episodes + ' 集 · 镜头 ' + ready + '/' + total,
    stageText: (card.progress_step && card.progress_step.label) || STAGE_TEXT[card.stage] || '制作中',
    progressText: percent + '%',
    progressStyle: 'width: ' + percent + '%;',
    updatedText: timeAgo(item.updated_at),
  };
}

Page({
  data: {
    viewState: 'loading',
    errorMessage: '',
    projects: [],
    tasks: [],
    userEmail: '',
  },

  onLoad() {
    const user = getUser();
    this.setData({ userEmail: (user && (user.nickname || user.email)) || '已登录' });
    // 小程序挂不住长请求，未完成任务只能定时拉进度
    this.poller = createPoller((tasks) => {
      this.setData({ tasks: tasks });
    });
  },

  onShow() {
    this.load();
    this.poller.start();
  },

  onHide() {
    this.poller.stop();
  },

  onUnload() {
    this.poller.stop();
  },

  onPullDownRefresh() {
    this.load().then(() => {
      wx.stopPullDownRefresh();
    });
  },

  load() {
    if (!this.data.projects.length) {
      this.setData({ viewState: 'loading' });
    }

    return request({ path: '/projects?limit=' + PAGE_LIMIT })
      .then((payload) => {
        const items = (payload && payload.items) || [];
        const list = items.map(toProjectView);
        this.setData({
          projects: list,
          viewState: list.length ? 'ready' : 'empty',
        });
      })
      .catch((err) => {
        // 已经有列表时（下拉刷新 / 从别的页回来）刷新失败，别把整页换成报错页，提示一下就好
        if (this.data.projects.length) {
          showError(err, '刷新失败');
          return;
        }
        this.setData({
          viewState: 'error',
          errorMessage: (err && err.message) || '加载失败',
        });
      });
  },

  handleRetry() {
    this.load();
  },

  handleOpen(event) {
    const id = event.currentTarget.dataset.id;
    wx.navigateTo({ url: '/pages/detail/detail?id=' + id });
  },

  handleCreate() {
    wx.navigateTo({ url: '/pages/create/create' });
  },

  handleLogout() {
    wx.showModal({
      title: '退出登录',
      content: '退出后需要重新输入账号密码。',
      confirmText: '退出',
      success: (res) => {
        if (!res.confirm) {
          return;
        }
        clearAuth();
        this.poller.stop();
        wx.reLaunch({ url: '/pages/login/login' });
      },
    });
  },
});
