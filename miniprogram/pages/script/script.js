// 剧本页：原文 → 分析 → 分集；每一集可单独改标题/梗概/正文，也能让 AI 重写这一集。
//
// 原文用 GET /projects/{id}/script 的 raw_text 回填（后端存的是最近一次分析用的那份），
// 所以「改两个字再重拆」不用重新粘一遍长文。分集正文才是分镜真正读的东西，
// 日常改动落在分集上（PATCH /episodes/{id}）。

const { request } = require('../../utils/api');
const { createPoller, watchTask } = require('../../utils/poller');
const { showError } = require('../../utils/feedback');

// 同步写文案的接口（写故事 / AI 优化）小程序最多等 60 秒；超时不等于失败，后端可能还在写
const SLOW_TEXT_HINT = '模型写得比较久，小程序最多等 60 秒。可以把想法写短一点再试，或者到网页版里写（网页版边写边显示）。';

const PREVIEW_LIMIT = 60;

function toEpisodeView(ep) {
  const body = (ep.script_text || '').replace(/\s+/g, ' ').trim();
  return {
    id: ep.id,
    index: ep.index,
    indexText: '第 ' + ep.index + ' 集',
    title: ep.title || '未命名',
    synopsis: ep.synopsis || '',
    scriptText: ep.script_text || '',
    bodyPreview: body.slice(0, PREVIEW_LIMIT) + (body.length > PREVIEW_LIMIT ? '…' : ''),
    charsText: (ep.script_text || '').length + ' 字',
  };
}

Page({
  data: {
    projectId: '',
    viewState: 'loading',
    errorMessage: '',
    projectTitle: '',
    episodes: [],
    tasks: [],

    // 一句话写故事
    idea: '',
    ideating: false,

    // 剧本原文 + 分析
    rawText: '',
    episodeCount: '',
    analyzing: false,

    // 分集编辑器
    editing: null,
    saving: false,
    optimizing: false,
  },

  onLoad(query) {
    const pid = query.pid || '';
    this.setData({ projectId: pid });
    if (query.title) {
      const title = decodeURIComponent(query.title);
      this.setData({ projectTitle: title });
      wx.setNavigationBarTitle({ title: '剧本 · ' + title });
    }

    this.poller = createPoller((tasks) => {
      const mine = tasks.filter((t) => t.projectId === pid);
      this.setData({ tasks: mine });
    });

    this.load();
  },

  onShow() {
    this.poller.start();
  },

  onHide() {
    this.poller.stop();
  },

  onUnload() {
    this.poller.stop();
    if (this.watcher) {
      this.watcher.stop();
    }
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },

  load() {
    const pid = this.data.projectId;
    if (!pid) {
      this.setData({ viewState: 'error', errorMessage: '缺少项目 ID' });
      return Promise.resolve();
    }

    return Promise.all([
      request({ path: '/projects/' + pid }),
      request({ path: '/projects/' + pid + '/episodes' }),
      request({ path: '/projects/' + pid + '/script' }),
    ])
      .then((results) => {
        const project = (results[0] && results[0].project) || null;
        const items = (results[1] && results[1].items) || [];
        const script = results[2] || {};

        const patch = {
          projectTitle: (project && project.title) || this.data.projectTitle,
          episodes: items.map(toEpisodeView),
          viewState: 'ready',
        };
        // 原文从上次分析里读回来，省得用户再粘一遍。
        // 只在用户还没动过输入框时覆盖，否则会把正在改的草稿冲掉。
        if (!this.rawTouched && script.raw_text) {
          patch.rawText = script.raw_text;
        }
        this.setData(patch);
      })
      .catch((err) => {
        if (this.data.viewState === 'ready') {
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

  // ---------- 一句话写故事 ----------

  onIdea(event) {
    this.setData({ idea: event.detail.value });
  },

  handleIdeate() {
    const idea = (this.data.idea || '').trim();
    if (idea.length < 2) {
      wx.showToast({ title: '写两句想法再生成', icon: 'none' });
      return;
    }
    if (this.data.ideating) {
      return;
    }

    this.setData({ ideating: true });
    wx.showLoading({ title: '正在写…', mask: true });

    request({
      path: '/projects/' + this.data.projectId + '/ideate',
      method: 'POST',
      // 同步接口：等模型写完直接返回文本，不建任务（写文案不是生成动作）
      data: { idea: idea },
      // 写故事是长文本生成，20 秒默认超时不够；60000 是小程序允许的上限
      timeout: 60000,
    })
      .then((payload) => {
        wx.hideLoading();
        const text = (payload && payload.text) || '';
        // 生成的稿子算「用户草稿」，别让随后的刷新用旧原文盖掉
        this.rawTouched = true;
        this.setData({ ideating: false, rawText: text });
        if (text) {
          wx.showToast({ title: '已写进下面的原文框', icon: 'none' });
        }
      })
      .catch((err) => {
        wx.hideLoading();
        this.setData({ ideating: false });
        if (err && err.code === -2) {
          showError({ message: SLOW_TEXT_HINT }, '', '还没写完');
          return;
        }
        showError(err, '生成失败');
      });
  },

  // ---------- 原文 + 分析 ----------

  onRawText(event) {
    // 标记用户动过输入框：之后的刷新不要再拿服务端原文覆盖他的草稿
    this.rawTouched = true;
    this.setData({ rawText: event.detail.value });
  },

  onEpisodeCount(event) {
    this.setData({ episodeCount: event.detail.value });
  },

  handleAnalyze() {
    const raw = (this.data.rawText || '').trim();
    if (raw.length < 20) {
      wx.showToast({ title: '原文太短，至少贴一段剧情', icon: 'none' });
      return;
    }
    if (this.data.analyzing) {
      return;
    }

    const hasEpisodes = this.data.episodes.length > 0;
    wx.showModal({
      title: hasEpisodes ? '重新分析会重建分集' : '开始分析',
      content: hasEpisodes
        ? '现有的 ' + this.data.episodes.length + ' 集会按新原文重新拆分，分镜也要重新拆，已出的成片会对不上、需要重新生成。确定继续？'
        : '模型会按剧情量拆集、写摘要和人物小传，可能要一两分钟（会调用文本模型）。',
      confirmText: '开始',
      success: (res) => {
        if (res.confirm) {
          this.submitAnalyze(raw);
        }
      },
    });
  },

  submitAnalyze(raw) {
    const count = parseInt(this.data.episodeCount, 10);
    const data = { raw_text: raw };
    // 不传 = 让模型按剧情量判断集数（后端以前默认 3，长篇全被压成 3 集）
    if (count > 0) {
      data.episode_count = count;
    }

    this.setData({ analyzing: true });
    wx.showLoading({ title: '提交中…', mask: true });

    request({
      path: '/projects/' + this.data.projectId + '/analyze',
      method: 'POST',
      data: data,
    })
      .then((payload) => {
        wx.hideLoading();
        const task = (payload && payload.task) || {};
        wx.showToast({ title: '已开始，跑完自动刷新', icon: 'none' });
        this.watchAnalyze(task.id);
      })
      .catch((err) => {
        wx.hideLoading();
        this.setData({ analyzing: false });
        showError(err, '提交失败');
      });
  },

  watchAnalyze(taskId) {
    if (!taskId) {
      this.setData({ analyzing: false });
      this.load();
      return;
    }
    if (this.watcher) {
      this.watcher.stop();
    }
    this.watcher = watchTask(taskId, {
      onDone: () => {
        this.setData({ analyzing: false });
        wx.showToast({ title: '分析完成', icon: 'success' });
        this.load();
      },
      onFail: (err) => {
        this.setData({ analyzing: false });
        wx.showModal({
          title: '分析失败',
          content: (err && err.message) || '稍后再试',
          showCancel: false,
        });
      },
    });
  },

  // ---------- 分集编辑器 ----------

  handleEdit(event) {
    const id = event.currentTarget.dataset.id;
    let target = null;
    for (let i = 0; i < this.data.episodes.length; i++) {
      if (this.data.episodes[i].id === id) {
        target = this.data.episodes[i];
        break;
      }
    }
    if (!target) {
      return;
    }
    // 进编辑器时记一份原样，关的时候比一下：改了没保存就先问一声，别点到遮罩上就全丢了
    this.editingOrigin = {
      title: target.title,
      synopsis: target.synopsis,
      scriptText: target.scriptText,
    };
    this.setData({
      editing: {
        id: target.id,
        indexText: target.indexText,
        title: target.title,
        synopsis: target.synopsis,
        scriptText: target.scriptText,
        charsText: target.charsText,
      },
    });
  },

  editorDirty() {
    const editing = this.data.editing;
    const origin = this.editingOrigin;
    if (!editing || !origin) {
      return false;
    }
    return (
      editing.title !== origin.title ||
      editing.synopsis !== origin.synopsis ||
      editing.scriptText !== origin.scriptText
    );
  },

  handleCloseEditor() {
    if (this.data.saving) {
      return;
    }
    if (!this.editorDirty()) {
      this.setData({ editing: null });
      return;
    }
    wx.showModal({
      title: '还没保存',
      content: '这一集的改动还没保存，关掉就丢了。',
      confirmText: '不保存',
      cancelText: '接着改',
      success: (res) => {
        if (res.confirm) {
          this.setData({ editing: null });
        }
      },
    });
  },

  onEditTitle(event) {
    this.setData({ 'editing.title': event.detail.value });
  },

  onEditSynopsis(event) {
    this.setData({ 'editing.synopsis': event.detail.value });
  },

  onEditScript(event) {
    const value = event.detail.value;
    this.setData({
      'editing.scriptText': value,
      'editing.charsText': value.length + ' 字',
    });
  },

  handleSave() {
    const editing = this.data.editing;
    if (!editing || this.data.saving) {
      return;
    }
    if (!(editing.title || '').trim()) {
      wx.showToast({ title: '标题不能空着', icon: 'none' });
      return;
    }
    this.setData({ saving: true });

    request({
      path:
        '/projects/' +
        this.data.projectId +
        '/episodes/' +
        editing.id,
      method: 'PATCH',
      // 只传改动的字段，别的集不受影响
      data: {
        title: editing.title,
        synopsis: editing.synopsis,
        script_text: editing.scriptText,
      },
    })
      .then(() => {
        this.setData({ saving: false, editing: null });
        wx.showToast({ title: '已保存', icon: 'success' });
        this.load();
      })
      .catch((err) => {
        this.setData({ saving: false });
        showError(err, '保存失败');
      });
  },

  // 同步接口：只重写这一集的标题 + 梗概，正文不动（正文改了分镜就对不上了）
  handleOptimize() {
    const editing = this.data.editing;
    if (!editing || this.data.optimizing) {
      return;
    }
    this.setData({ optimizing: true });

    request({
      path:
        '/projects/' +
        this.data.projectId +
        '/episodes/' +
        editing.id +
        '/optimize',
      method: 'POST',
      data: {},
      // 同步等模型重写，同样要放宽到上限
      timeout: 60000,
    })
      .then((payload) => {
        const ep = (payload && payload.episode) || {};
        this.setData({
          optimizing: false,
          'editing.title': ep.title || editing.title,
          'editing.synopsis': ep.synopsis || editing.synopsis,
        });
        wx.showToast({ title: '已重写，记得保存', icon: 'none' });
      })
      .catch((err) => {
        this.setData({ optimizing: false });
        if (err && err.code === -2) {
          showError({ message: SLOW_TEXT_HINT }, '', '还没写完');
          return;
        }
        showError(err, '优化失败');
      });
  },

  handleOpenEpisode(event) {
    const id = event.currentTarget.dataset.id;
    const title = event.currentTarget.dataset.title;
    wx.navigateTo({
      url:
        '/pages/episode/episode?pid=' +
        this.data.projectId +
        '&eid=' +
        id +
        '&title=' +
        encodeURIComponent(title || ''),
    });
  },
});
