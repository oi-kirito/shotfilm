const { request } = require('../../utils/api');
const { mediaURL } = require('../../utils/format');
const { createPoller, watchTask } = require('../../utils/poller');
const { showError } = require('../../utils/feedback');

// 片段（clip）里有多个镜头（shot），列表上只标数量和景别，点开才看完整镜头信息
function toClipView(clip) {
  const shots = clip.shots || [];
  const sizes = [];
  for (let i = 0; i < shots.length; i++) {
    if (shots[i].shot_size && sizes.indexOf(shots[i].shot_size) === -1) {
      sizes.push(shots[i].shot_size);
    }
  }

  const duration = Number(clip.duration_sec) || 0;
  const video = mediaURL(clip.video_url);
  const videoStatus = String(clip.video_status || '');

  // 片段状态和网页版时间轴同一套说法：旧稿 = 分镜改过、现在这条是按旧提示词出的，还能看但该重新生成
  let statusText = '未出片';
  let statusClass = '';
  if (videoStatus === 'failed' || videoStatus === 'failed_hard') {
    statusText = video ? '重新生成失败' : '出片失败';
    statusClass = 'is-bad';
  } else if (video && videoStatus === 'stale') {
    statusText = '旧稿';
    statusClass = 'is-warn';
  } else if (video) {
    statusText = '已出片';
    statusClass = 'is-ready';
  } else if (videoStatus === 'running' || videoStatus === 'queued' || videoStatus === 'generating') {
    statusText = '出片中';
    statusClass = 'is-warn';
  }

  // 「片段 3 · 12.0 秒 · 4 个镜头」：时长没写（老数据）就不显示「0.0 秒」
  const meta = ['片段 ' + clip.index];
  if (duration > 0) {
    meta.push(duration.toFixed(1) + ' 秒');
  }
  meta.push(shots.length ? shots.length + ' 个镜头' : '还没拆分镜');

  return {
    id: clip.id,
    index: clip.index,
    title: clip.title || '片段 ' + clip.index,
    metaText: meta.join(' · '),
    sizeText: sizes.join(' / '),
    poster: mediaURL(clip.last_frame_url),
    video: video,
    // 旧稿也能播：先看看再决定要不要重新生成
    ready: !!video,
    statusText: statusText,
    statusClass: statusClass,
  };
}

Page({
  data: {
    projectId: '',
    episodeId: '',
    viewState: 'loading',
    errorMessage: '',
    episode: null,
    clips: [],
    tasks: [],
    playing: null,

    // 写入类操作：同一时间只允许一个，避免连点把后端排满
    pending: '',
    // 导出：后端任务跑起来后这里显示进度
    exporting: false,
    exportStage: '',
    // 进度浮层可以收起 —— 导出要跑几分钟，不能把人锁在浮层里
    exportSheetOpen: false,
  },

  onLoad(query) {
    const pid = query.pid || '';
    const eid = query.eid || '';
    this.setData({ projectId: pid, episodeId: eid });

    if (query.title) {
      wx.setNavigationBarTitle({ title: decodeURIComponent(query.title) });
    }

    this.poller = createPoller((tasks) => {
      const mine = tasks.filter((task) => {
        return task.episodeId === eid;
      });
      this.setData({ tasks: mine });
    });

    this.load();
  },

  onShow() {
    this.poller.start();
    // 从后台切回来时刷新一次，出片进度可能变了
    if (this.data.viewState === 'ready') {
      this.load();
    }
  },

  onHide() {
    this.poller.stop();
  },

  onUnload() {
    this.poller.stop();
    if (this.exporter) {
      this.exporter.stop();
    }
  },

  onPullDownRefresh() {
    this.load().then(() => {
      wx.stopPullDownRefresh();
    });
  },

  load() {
    const pid = this.data.projectId;
    const eid = this.data.episodeId;

    if (!pid || !eid) {
      this.setData({ viewState: 'error', errorMessage: '缺少项目或分集参数' });
      return Promise.resolve();
    }

    return request({ path: '/projects/' + pid + '/episodes/' + eid + '/fragments' })
      .then((payload) => {
        const rawClips = (payload && payload.clips) || [];
        const list = rawClips.map(toClipView);
        this.setData({
          episode: payload.episode || null,
          clips: list,
          viewState: 'ready',
        });
      })
      .catch((err) => {
        if (this.data.viewState === 'ready' && this.data.episode) {
          showError(err, '刷新失败');
          return;
        }
        this.setData({
          viewState: 'error',
          errorMessage: (err && err.message) || '加载失败',
        });
      });
  },

  // 底部按钮：有一个在提交 / 正在导出时其余都先别点（导出读的是当前成片，边导边重出会对不上）
  isBusy() {
    if (this.data.pending) {
      return true;
    }
    if (this.data.exporting) {
      wx.showToast({ title: '正在导出本集，等导出完再操作', icon: 'none' });
      return true;
    }
    return false;
  },

  handleRetry() {
    this.load();
  },

  handlePlay(event) {
    const id = event.currentTarget.dataset.id;
    let target = null;
    for (let i = 0; i < this.data.clips.length; i++) {
      if (this.data.clips[i].id === id) {
        target = this.data.clips[i];
        break;
      }
    }
    if (!target) {
      return;
    }
    if (!target.ready) {
      wx.showToast({ title: '这一片段还没出片', icon: 'none' });
      return;
    }
    // 同一时间只放一个播放器，避免多个 video 同时解码
    this.setData({ playing: target });
  },

  handleClosePlayer() {
    this.setData({ playing: null });
  },

  // ---------- 生成分镜 ----------

  handleStoryboard() {
    if (this.isBusy()) {
      return;
    }
    const hasClips = this.data.clips.length > 0;

    const run = (force) => {
      this.setData({ pending: 'storyboard' });
      request({
        path:
          '/projects/' + this.data.projectId + '/episodes/' + this.data.episodeId + '/storyboard',
        method: 'POST',
        // force=true 才会覆盖已有分镜；否则后端直接报错不默默删
        data: { force: force },
      })
        .then(() => {
          this.setData({ pending: '' });
          wx.showToast({ title: '已开始拆镜', icon: 'none' });
        })
        .catch((err) => {
          this.setData({ pending: '' });
          showError(err, '提交失败');
        });
    };

    if (hasClips) {
      wx.showModal({
        title: '重新拆镜',
        content: '这一集已有 ' + this.data.clips.length + ' 个片段，重新拆镜会按剧本正文重排，已出的成片会对不上、需要重新生成。确定继续？',
        confirmText: '重新拆镜',
        success: (res) => {
          if (res.confirm) {
            run(true);
          }
        },
      });
      return;
    }
    run(false);
  },

  // ---------- 生成本集 ----------

  handleRender() {
    if (this.isBusy()) {
      return;
    }
    wx.showModal({
      title: '生成本集',
      content: '按现有分镜逐片段写提示词并出片。一段要几分钟，整集可能跑很久，会消耗出片额度。',
      confirmText: '开始',
      success: (res) => {
        if (!res.confirm) {
          return;
        }
        this.setData({ pending: 'render' });
        request({
          path: '/projects/' + this.data.projectId + '/episodes/' + this.data.episodeId + '/render',
          method: 'POST',
          // 不传 ratio = 跟随项目画幅（写死 16:9 会把竖屏项目出成横屏）
          data: { mode: 'video', first_frame_source: 'auto', reset: true },
        })
          .then(() => {
            this.setData({ pending: '' });
            wx.showToast({ title: '已开始出片', icon: 'none' });
          })
          .catch((err) => {
            this.setData({ pending: '' });
            showError(err, '提交失败');
          });
      },
    });
  },

  // ---------- 一键出片 ----------

  handleAuto() {
    if (this.isBusy()) {
      return;
    }
    wx.showModal({
      title: '一键生成整集',
      content: '没编片段的分镜会自动编好，再逐片段写提示词、出片。已经出过的片段不会重新生成。会消耗出片额度。',
      confirmText: '开始',
      success: (res) => {
        if (!res.confirm) {
          return;
        }
        this.setData({ pending: 'auto' });
        request({
          path: '/projects/' + this.data.projectId + '/episodes/' + this.data.episodeId + '/auto',
          method: 'POST',
          data: { mode: 'video', first_frame_source: 'auto', reuse_prompts: true },
        })
          .then(() => {
            this.setData({ pending: '' });
            wx.showToast({ title: '已开始一键出片', icon: 'none' });
          })
          .catch((err) => {
            this.setData({ pending: '' });
            showError(err, '提交失败');
          });
      },
    });
  },

  // ---------- 导出本集 ----------
  //
  // 导出是 ffmpeg 重编码，几分钟起步 —— wx.request 60 秒必挂。
  // 所以只建任务、拿 id 轮询，好了再下载。后端同一集只允许一个导出任务，
  // 连点也只会拿到同一个 id（reused=true）。

  handleExport() {
    if (this.data.exporting) {
      // 已经在导出了：把浮层叫回来，接着看进度（任务本身不用重建）
      this.setData({ exportSheetOpen: true });
      return;
    }
    this.createExport(false);
  },

  handleHideExport() {
    this.setData({ exportSheetOpen: false });
  },

  // skipMissing：有片段没出片时，用户确认「跳过没出的接着导」（后端字段 skip_missing）
  createExport(skipMissing) {
    this.setData({ exporting: true, exportSheetOpen: true, exportStage: '正在检查成片…' });

    request({
      path:
        '/projects/' + this.data.projectId + '/episodes/' + this.data.episodeId + '/export-task',
      method: 'POST',
      // 以前传的是 allow_preview，后端不认这个字段：点「仍然导出」永远拿到同一个 409，一直弹同一个框
      data: { skip_missing: !!skipMissing },
    })
      .then((payload) => {
        const task = (payload && payload.task) || {};
        if (!task.id) {
          throw { message: '没拿到导出任务，稍后再试' };
        }
        if (payload.reused) {
          this.setData({ exportStage: '这一集正在导出，接着等…' });
        }
        this.watchExport(task.id);
      })
      .catch((err) => {
        this.setData({ exporting: false, exportSheetOpen: false, exportStage: '' });

        // 409 = 有片段还没出片，要用户明确确认「跳过没出的」；已经带了 skip_missing 还 409 就别再循环弹
        if (err && err.code === 409 && !skipMissing) {
          wx.showModal({
            title: '有片段还没出片',
            content: (err.message || '这一集有片段还没出片') + '\n\n跳过这些片段，先把已出好的导出来？',
            confirmText: '跳过导出',
            cancelText: '先不导',
            success: (res) => {
              if (res.confirm) {
                this.createExport(true);
              }
            },
          });
          return;
        }
        showError(err, '导出失败', '导出没成功');
      });
  },

  watchExport(taskId) {
    if (this.exporter) {
      this.exporter.stop();
    }
    this.exporter = watchTask(taskId, {
      interval: 4000,
      onUpdate: (snapshot) => {
        // 一次性长跑的任务 progress 全程 0，别显示 0% 让人以为卡住
        this.setData({
          exportStage: snapshot.stage || '正在拼接成片…（一集几十秒到几分钟）',
        });
      },
      onDone: (result) => {
        this.setData({ exporting: false, exportSheetOpen: false, exportStage: '' });
        this.offerExport(result);
      },
      onFail: (err) => {
        this.setData({ exporting: false, exportSheetOpen: false, exportStage: '' });
        wx.showModal({
          title: '导出失败',
          content: (err && err.message) || '稍后再试',
          showCancel: false,
        });
      },
    });
  },

  offerExport(result) {
    // 后端把成片信息放在 result.assembly 里（url / seconds / size_bytes / clips / warning）；
    // 以前直接读 result.url 永远是空，导出完什么都不弹。老格式（平铺）也兼容。
    const info = (result && result.assembly) || result || {};
    const seconds = Math.round(Number(info.seconds) || 0);
    const sizeMb = (Number(info.size_bytes) || 0) / 1024 / 1024;
    const sizeText = sizeMb >= 10 ? Math.round(sizeMb) + ' MB' : sizeMb.toFixed(1) + ' MB';
    const url = mediaURL(info.url || '');
    if (!url) {
      wx.showModal({
        title: '导出完成',
        content: '导出已完成，但没拿到下载地址。可以到网页版「任务」里下载这一集。',
        showCancel: false,
        confirmText: '知道了',
      });
      return;
    }

    let content = (info.clips || 0) + ' 段拼成一条，' + seconds + ' 秒 / ' + sizeText + '。';
    if (info.warning) {
      content += '\n' + info.warning + '。';
    }
    content += '\n要存到相册吗？';

    wx.showModal({
      title: '导出完成',
      content: content,
      confirmText: '存相册',
      cancelText: '复制链接',
      success: (res) => {
        if (res.confirm) {
          this.saveToAlbum(url);
        } else {
          wx.setClipboardData({ data: url });
        }
      },
    });
  },

  saveToAlbum(url) {
    wx.showLoading({ title: '下载中…', mask: true });
    wx.downloadFile({
      url: url,
      success: (res) => {
        if (res.statusCode !== 200) {
          wx.hideLoading();
          wx.showToast({ title: '下载失败（' + res.statusCode + '）', icon: 'none' });
          return;
        }
        wx.saveVideoToPhotosAlbum({
          filePath: res.tempFilePath,
          success: () => {
            wx.hideLoading();
            wx.showToast({ title: '已存到相册', icon: 'success' });
          },
          fail: (err) => {
            wx.hideLoading();
            const msg = (err && err.errMsg) || '';
            if (msg.indexOf('auth') >= 0 || msg.indexOf('deny') >= 0) {
              wx.showModal({
                title: '没有相册权限',
                content: '去「设置 → 相册」允许保存后再试，或者复制链接到浏览器下载。',
                confirmText: '去设置',
                success: (r) => {
                  if (r.confirm) {
                    wx.openSetting();
                  }
                },
              });
              return;
            }
            wx.showToast({ title: '保存失败', icon: 'none' });
          },
        });
      },
      fail: () => {
        wx.hideLoading();
        wx.showToast({ title: '下载失败，检查网络', icon: 'none' });
      },
    });
  },
});
