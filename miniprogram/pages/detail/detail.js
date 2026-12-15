const { request } = require('../../utils/api');
const { mediaURL, clampPercent } = require('../../utils/format');
const { createPoller } = require('../../utils/poller');
const { showError } = require('../../utils/feedback');

function toEpisodeView(episode, stat) {
  const percent = clampPercent(stat ? stat.pct : 0);
  const total = stat ? stat.total : 0;
  const ready = stat ? stat.ready : 0;

  return {
    id: episode.id,
    index: episode.index,
    indexText: '第 ' + episode.index + ' 集',
    title: episode.title || '未命名',
    synopsis: episode.synopsis || '',
    thumb: mediaURL(stat ? stat.thumb : ''),
    // episode-stats 的 total / ready 按「片段」数（一个片段一条视频），不是镜头数
    progressText: total ? ready + '/' + total + ' 个片段已出片' : '还没拆分镜',
    percentText: percent + '%',
    progressStyle: 'width: ' + percent + '%;',
  };
}

Page({
  data: {
    projectId: '',
    viewState: 'loading',
    errorMessage: '',
    project: null,
    projectTitle: '',
    // 头部三个数字：老项目 / 老后端可能没有 comic_card，算好再给 WXML，别显示成「%」
    statReady: 0,
    statProgress: 0,
    episodes: [],
    tasks: [],
  },

  onLoad(query) {
    const id = query.id || '';
    this.setData({ projectId: id });

    this.poller = createPoller((tasks) => {
      // 只留这个项目的任务，别把别的剧进度显示到这儿
      const mine = tasks.filter((task) => {
        return task.projectId === id;
      });
      this.setData({ tasks: mine });
    });

    this.load();
  },

  onShow() {
    this.poller.start();
    // 从剧本 / 资产页改完回来要看到最新标题与进度，不能停在进页时那份数据
    if (this.data.viewState === 'ready') {
      this.load();
    }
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
    const id = this.data.projectId;
    if (!id) {
      this.setData({ viewState: 'error', errorMessage: '缺少项目 ID' });
      return Promise.resolve();
    }

    return Promise.all([
      request({ path: '/projects/' + id }),
      request({ path: '/projects/' + id + '/episodes' }),
      request({ path: '/projects/' + id + '/episode-stats' }),
    ])
      .then((results) => {
        const project = results[0].project || null;
        const episodes = (results[1] && results[1].items) || [];
        const stats = (results[2] && results[2].items) || [];

        // 分集统计是另一个接口给的，按 episode_id 对齐后再渲染
        const statMap = {};
        for (let i = 0; i < stats.length; i++) {
          statMap[stats[i].episode_id] = stats[i];
        }

        const list = [];
        for (let i = 0; i < episodes.length; i++) {
          list.push(toEpisodeView(episodes[i], statMap[episodes[i].id]));
        }

        const card = (project && project.comic_card) || {};
        this.setData({
          project: project,
          projectTitle: (project && project.title) || '',
          statReady: Number(card.fragment_ready) || 0,
          statProgress: clampPercent(card.progress),
          episodes: list,
          viewState: 'ready',
        });

        if (project && project.title) {
          wx.setNavigationBarTitle({ title: project.title });
        }
      })
      .catch((err) => {
        // 页面已经有内容（回到前台 / 下拉刷新）时刷新失败只提示，不把整页换成报错页
        if (this.data.viewState === 'ready' && this.data.project) {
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

  handleOpenScript() {
    wx.navigateTo({
      url:
        '/pages/script/script?pid=' +
        this.data.projectId +
        '&title=' +
        encodeURIComponent(this.data.projectTitle || ''),
    });
  },

  handleOpenAssets() {
    wx.navigateTo({
      url:
        '/pages/assets/assets?pid=' +
        this.data.projectId +
        '&title=' +
        encodeURIComponent(this.data.projectTitle || ''),
    });
  },

  handleOpenEpisode(event) {
    const episodeId = event.currentTarget.dataset.id;
    const title = event.currentTarget.dataset.title;
    wx.navigateTo({
      url:
        '/pages/episode/episode?pid=' +
        this.data.projectId +
        '&eid=' +
        episodeId +
        '&title=' +
        encodeURIComponent(title || ''),
    });
  },
});
