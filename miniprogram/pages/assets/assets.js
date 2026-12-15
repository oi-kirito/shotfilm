// 素材库：角色 / 场景 / 道具三类的图与配音（和网页版一样叫「素材」，不叫资产）。
//
// 素材是分镜提示词的来源 —— 图没出、配音没录，后面出片就会跑偏或没声音，
// 所以这一页的核心动作就是「出图」和「配音」两件事，外加一次批量补齐。

const { request } = require('../../utils/api');
const { mediaURL } = require('../../utils/format');
const { showError } = require('../../utils/feedback');

const KINDS = [
  { key: '', label: '全部' },
  { key: 'character', label: '角色' },
  { key: 'scene', label: '场景' },
  { key: 'prop', label: '道具' },
];

const KIND_LABELS = { character: '角色', scene: '场景', prop: '道具' };

function toAssetView(asset) {
  const image = mediaURL(asset.image_url);
  const audio = mediaURL(asset.audio_url);
  const status = String(asset.status || '');

  // 先看「正在生成」：已经有图、又在重新生成时，以前显示「已出图」，看不出新图在路上
  let statusText = '待出图';
  let statusClass = '';
  if (status === 'generating' || status === 'running') {
    statusText = '生成中';
    statusClass = 'busy';
  } else if (image && asset.style_stale) {
    // 和网页版素材卡同一个判断：出图时的风格和项目现在的风格不一样
    statusText = '风格已变';
    statusClass = 'busy';
  } else if (image) {
    statusText = '已出图';
    statusClass = 'ok';
  } else if (status === 'failed') {
    statusText = '出图失败';
    statusClass = 'bad';
  }

  return {
    id: asset.id,
    kind: asset.kind,
    kindLabel: KIND_LABELS[asset.kind] || asset.kind,
    name: asset.name || '未命名',
    description: asset.description || '',
    thumb: image,
    initial: (asset.name || '?').slice(0, 1),
    statusText: statusText,
    statusClass: statusClass,
    hasAudio: !!audio,
    audioText: asset.audio_text || '',
    styleStale: !!(image && asset.style_stale),
  };
}

// 按 kind 分组，空组不显示 —— 一部剧往往只建了角色和场景
function groupBy(assets) {
  const order = ['character', 'scene', 'prop'];
  const groups = [];
  for (let i = 0; i < order.length; i++) {
    const key = order[i];
    const items = assets.filter((a) => a.kind === key);
    if (items.length) {
      groups.push({ key: key, label: KIND_LABELS[key], count: items.length, items: items });
    }
  }
  // 未知 kind 兜到最后一组，避免后端加类型后素材「凭空消失」
  // 用数组判断：以前拿逗号拼的字符串 indexOf，kind 为空串或 'char' 这种片段也会被当成「已知」
  const rest = assets.filter((a) => order.indexOf(a.kind) === -1);
  if (rest.length) {
    groups.push({ key: 'other', label: '其他', count: rest.length, items: rest });
  }
  return groups;
}

Page({
  data: {
    projectId: '',
    kinds: KINDS,
    kind: '',
    kindLabel: '',
    viewState: 'loading',
    errorMessage: '',
    groups: [],
    total: 0,
    busy: '',
    tasks: [],

    // 配音弹层
    voice: null,
    voiceNames: [],
    voiceKeys: [],
    voiceIndex: 0,
    voicing: false,
  },

  onLoad(query) {
    const pid = query.pid || '';
    this.setData({ projectId: pid });
    if (query.title) {
      wx.setNavigationBarTitle({ title: '素材库 · ' + decodeURIComponent(query.title) });
    }
    this.load();
    this.loadVoices();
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

    this.setData({ viewState: this.data.groups.length ? 'ready' : 'loading' });

    let path = '/projects/' + pid + '/assets';
    if (this.data.kind) {
      path += '?kind=' + this.data.kind;
    }

    return request({ path: path })
      .then((payload) => {
        const items = ((payload && payload.items) || []).map(toAssetView);
        this.setData({
          groups: groupBy(items),
          total: items.length,
          viewState: items.length ? 'ready' : 'empty',
        });
      })
      .catch((err) => {
        if (this.data.groups.length) {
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

  handleKind(event) {
    const key = event.currentTarget.dataset.key;
    if (key === this.data.kind) {
      return;
    }
    // 换分类先清掉旧列表，免得新分类还没回来时页面上仍是上一类的素材
    this.setData({ kind: key, kindLabel: KIND_LABELS[key] || '', groups: [], total: 0 });
    this.load();
  },

  // ---------- 批量 ----------

  handleExtract() {
    if (this.data.busy) {
      return;
    }
    wx.showModal({
      title: '重新提取素材',
      content: '按当前剧本重新扫一遍人物 / 场景 / 道具（会调用一次文本模型）。已有素材会按名字对齐，不会重复建；新增的素材要另外出图。',
      confirmText: '开始',
      success: (res) => {
        if (!res.confirm) {
          return;
        }
        this.setData({ busy: 'extract' });
        request({
          path: '/projects/' + this.data.projectId + '/analyze',
          method: 'POST',
          // assets_only = 只重取素材列表，不重建分集 / 不改摘要
          data: { assets_only: true },
        })
          .then(() => {
            this.setData({ busy: '' });
            wx.showToast({ title: '已开始提取', icon: 'none' });
            setTimeout(() => this.load(), 6000);
          })
          .catch((err) => {
            this.setData({ busy: '' });
            showError(err, '提交失败');
          });
      },
    });
  },

  handleGenerateAll() {
    if (this.data.busy) {
      return;
    }
    wx.showModal({
      title: '一键出全部图',
      content: '把还没有图的素材一次性排队生成。张数多时会跑很久，会消耗出图额度。',
      confirmText: '开始',
      success: (res) => {
        if (!res.confirm) {
          return;
        }
        this.setData({ busy: 'all' });
        request({
          path: '/projects/' + this.data.projectId + '/assets/generate-all',
          method: 'POST',
          data: {},
        })
          .then((payload) => {
            const count = ((payload && payload.tasks) || []).length;
            this.setData({ busy: '' });
            wx.showToast({
              title: count ? '已排 ' + count + ' 张' : '没有需要出的图',
              icon: 'none',
            });
            setTimeout(() => this.load(), 6000);
          })
          .catch((err) => {
            this.setData({ busy: '' });
            showError(err, '提交失败');
          });
      },
    });
  },

  // ---------- 单张 ----------

  handleAsset(event) {
    const id = event.currentTarget.dataset.id;
    let target = null;
    for (let i = 0; i < this.data.groups.length; i++) {
      const items = this.data.groups[i].items;
      for (let j = 0; j < items.length; j++) {
        if (items[j].id === id) {
          target = items[j];
          break;
        }
      }
      if (target) {
        break;
      }
    }
    if (!target) {
      return;
    }

    // 菜单按这张素材的情况给：没图就别列「看大图」（以前点了什么都不发生）
    const actions = [];
    if (target.thumb) {
      actions.push({ key: 'preview', label: '看大图' });
    }
    actions.push({ key: 'regen', label: target.thumb ? '重新生成这张图' : '生成这张图' });
    actions.push({ key: 'voice', label: target.hasAudio ? '重新配音' : '配音' });

    wx.showActionSheet({
      itemList: actions.map((a) => a.label),
      success: (res) => {
        const picked = actions[res.tapIndex];
        if (!picked) {
          return;
        }
        if (picked.key === 'preview') {
          wx.previewImage({ urls: [target.thumb] });
        } else if (picked.key === 'regen') {
          this.confirmRegenerate(target);
        } else if (picked.key === 'voice') {
          this.openVoice(target);
        }
      },
    });
  },

  // 出图要花钱：以前在菜单里点一下就直接提交，这里和网页版一样先确认
  confirmRegenerate(asset) {
    wx.showModal({
      title: asset.thumb ? '重新生成这张图' : '生成这张图',
      content:
        '按当前项目风格给「' +
        asset.name +
        '」' +
        (asset.thumb ? '重新出一张图，新图出来后替换现在这张。' : '出一张图。') +
        '会消耗出图额度。',
      confirmText: asset.thumb ? '重新生成' : '生成',
      success: (res) => {
        if (res.confirm) {
          this.regenerate(asset);
        }
      },
    });
  },

  regenerate(asset) {
    // size / ratio 是查询参数（后端签名如此），不传就走默认 2K / 项目画幅
    request({
      path:
        '/projects/' + this.data.projectId + '/assets/' + asset.id + '/generate',
      method: 'POST',
      data: {},
    })
      .then(() => {
        wx.showToast({ title: '已排队，出好自动刷新', icon: 'none' });
        setTimeout(() => this.load(), 5000);
      })
      .catch((err) => {
        showError(err, '提交失败');
      });
  },

  // ---------- 配音 ----------

  loadVoices() {
    request({ path: '/projects/' + this.data.projectId + '/voices' })
      .then((payload) => {
        const items = (payload && payload.items) || [];
        const names = [];
        const keys = [];
        for (let i = 0; i < items.length; i++) {
          names.push(items[i].name || items[i].key);
          keys.push(items[i].key);
        }
        let index = 0;
        if (payload && payload.default) {
          const at = keys.indexOf(payload.default);
          if (at >= 0) {
            index = at;
          }
        }
        this.setData({ voiceNames: names, voiceKeys: keys, voiceIndex: index });
      })
      .catch(() => {
        // 音色列表拿不到不影响出图，静默
      });
  },

  openVoice(asset) {
    if (!this.data.voiceNames.length) {
      // 进页时音色列表没拿到（网络抖了一下）：再拉一次，别让用户只能退出重进
      wx.showToast({ title: '音色列表没加载到，正在重试', icon: 'none' });
      this.loadVoices();
      return;
    }
    this.setData({
      voice: {
        id: asset.id,
        name: asset.name,
        text: asset.audioText || asset.description || '',
        voiceKey: this.data.voiceKeys[this.data.voiceIndex] || '',
        voiceName: this.data.voiceNames[this.data.voiceIndex] || '',
      },
    });
  },

  handleCloseVoice() {
    this.setData({ voice: null });
  },

  onVoiceText(event) {
    this.setData({ 'voice.text': event.detail.value });
  },

  onVoicePick(event) {
    const index = Number(event.detail.value) || 0;
    this.setData({
      voiceIndex: index,
      'voice.voiceKey': this.data.voiceKeys[index] || '',
      'voice.voiceName': this.data.voiceNames[index] || '',
    });
  },

  handleVoice() {
    const voice = this.data.voice;
    if (!voice || this.data.voicing) {
      return;
    }
    const text = (voice.text || '').trim();
    if (!text) {
      wx.showToast({ title: '先写要念的台词', icon: 'none' });
      return;
    }

    this.setData({ voicing: true });
    request({
      path: '/projects/' + this.data.projectId + '/voice',
      method: 'POST',
      data: {
        target: 'asset',
        id: voice.id,
        voice_key: voice.voiceKey,
        text: text,
        // 改过文案就重生成，否则后端会复用旧音频
        overwrite: true,
        speed: 1,
        format: 'mp3',
      },
    })
      .then(() => {
        this.setData({ voicing: false, voice: null });
        wx.showToast({ title: '已开始合成', icon: 'none' });
        setTimeout(() => this.load(), 6000);
      })
      .catch((err) => {
        this.setData({ voicing: false });
        showError(err, '提交失败');
      });
  },
});
