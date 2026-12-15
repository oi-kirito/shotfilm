// 新建项目。
//
// 这里只解决「起个名字 + 选题材/画风/镜头档位」—— 一句话写故事要挂在项目下面
// （POST /projects/{id}/ideate），所以真正的剧本创作放在创建之后的剧本页做。
// 创建成功直接 redirectTo 剧本页：用户下一步一定是写/粘剧本。

const { request } = require('../../utils/api');
const { showError } = require('../../utils/feedback');

// 与后端 models/project.py 的 PROJECT_STYLES 对齐；未知值后端会静默回退成 3d
const STYLES = [
  { key: '3d', label: '3D 动漫' },
  { key: 'realistic', label: '仿真人' },
];

// PROMPT_DURATIONS：单个镜头最多几秒，决定分镜拆多碎
const TIERS = [
  { value: 10, label: '10 秒' },
  { value: 15, label: '15 秒' },
];

Page({
  data: {
    types: [],
    typeKey: '',
    styles: STYLES,
    styleKey: '3d',
    tiers: TIERS,
    tier: 10,
    title: '',
    description: '',
    submitting: false,
  },

  onLoad() {
    this.loadTypes();
  },

  loadTypes() {
    return request({ path: '/projects/types' })
      .then((payload) => {
        const items = (payload && payload.items) || [];
        this.setData({
          types: items,
          typeKey: items.length ? items[0].key : '',
        });
        if (!items.length) {
          wx.showToast({ title: '后台还没配置题材，会用默认题材', icon: 'none' });
        }
      })
      .catch((err) => {
        // 题材拿不到也能建（后端会落到默认题材），提示一下即可
        showError(err, '题材没加载出来，会用默认题材');
      });
  },

  onTitle(event) {
    this.setData({ title: event.detail.value });
  },

  onDesc(event) {
    this.setData({ description: event.detail.value });
  },

  onType(event) {
    this.setData({ typeKey: event.currentTarget.dataset.key });
  },

  onStyle(event) {
    this.setData({ styleKey: event.currentTarget.dataset.key });
  },

  onTier(event) {
    this.setData({ tier: Number(event.currentTarget.dataset.value) });
  },

  handleCreate() {
    if (this.data.submitting) {
      return;
    }
    const title = (this.data.title || '').trim();
    if (!title) {
      wx.showToast({ title: '先给这部剧起个名字', icon: 'none' });
      return;
    }

    this.setData({ submitting: true });

    request({
      path: '/projects',
      method: 'POST',
      data: {
        title: title,
        description: (this.data.description || '').trim() || null,
        type: this.data.typeKey,
        prod_style: this.data.styleKey,
        shot_tier: this.data.tier,
        config: {},
      },
    })
      .then((payload) => {
        const project = (payload && payload.project) || {};
        if (!project.id) {
          throw { message: '创建成功但没拿到项目 ID，请回列表刷新' };
        }
        wx.redirectTo({
          url:
            '/pages/script/script?pid=' +
            project.id +
            '&title=' +
            encodeURIComponent(project.title || title),
        });
      })
      .catch((err) => {
        this.setData({ submitting: false });
        showError(err, '创建失败');
      });
  },
});
