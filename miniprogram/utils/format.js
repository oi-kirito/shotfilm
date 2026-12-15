// 展示层的小工具：媒体绝对地址、任务名、时间与百分比的格式化。
//
// WXML 里不能调函数、不能写复杂表达式，所有换算必须在 JS 里做完再塞进 data。

const { BASE_URL } = require('./config');

// 后端存的是 /static/... 这类相对路径（数据库里就是相对路径），
// 展示前拼成绝对地址；已经是 http(s) 的（外部素材）原样返回。
function mediaURL(path) {
  if (!path) {
    return '';
  }
  if (path.indexOf('http://') === 0 || path.indexOf('https://') === 0) {
    return path;
  }
  return BASE_URL + path;
}

// 任务类型 → 中文名。叫法和网页版 frontend/src/lib/taskLabels.ts 保持一致，
// 两边同一个任务不要一个叫「镜头渲染」一个叫「出片」。
const TASK_LABELS = {
  'comic/analyze_script': '剧本分析',
  'comic/auto_episode': '整集生成',
  // extract_assets 实际是给素材出图（「重新提取」走的是 analyze_script + assets_only）
  'comic/extract_assets': '素材出图',
  'comic/generate_storyboard': '生成分镜',
  'comic/render_episode': '整集出片',
  'comic/render_fragment': '出片',
  'comic/synthesize_voice': '配音',
  'comic/generate_clip_prompt': '生成片段提示词',
  'comic/precompile_h3': '准备英文稿',
  'comic/junction_verify': '衔接核验',
  'comic/character_check': '人物一致性检查',
  'comic/export_episode': '整集导出',
  'image/generate': '出图',
  'video/generate': '出视频',
  'audio/generate': '出音频',
};

// 只有 ASCII 的内部类型名（precompile_xxx 这种）不直接露给用户
function taskLabel(domain, taskType) {
  const key = domain + '/' + taskType;
  if (TASK_LABELS[key]) {
    return TASK_LABELS[key];
  }
  const raw = String(taskType || '');
  return raw && !/^[\x00-\x7f]*$/.test(raw) ? raw : '处理任务';
}

// 排队中的状态：还没真正开跑，进度条前面写「排队中」而不是「进行中」
const WAITING_STATUSES = ['pending', 'leased', 'queued', 'requeued'];

function clampPercent(value) {
  const n = Number(value);
  if (!n || n < 0 || isNaN(n)) {
    return 0;
  }
  return n > 100 ? 100 : Math.round(n);
}

// 相对时间：列表里显示「3 分钟前」比一串 ISO 时间好读
function timeAgo(iso) {
  if (!iso) {
    return '';
  }
  const then = new Date(iso).getTime();
  if (isNaN(then)) {
    return '';
  }
  const diff = Date.now() - then;
  const min = Math.floor(diff / 60000);
  if (min < 1) {
    return '刚刚';
  }
  if (min < 60) {
    return min + ' 分钟前';
  }
  const hour = Math.floor(min / 60);
  if (hour < 24) {
    return hour + ' 小时前';
  }
  const day = Math.floor(hour / 24);
  if (day < 30) {
    return day + ' 天前';
  }
  return Math.floor(day / 30) + ' 个月前';
}

// 把任务对象转成 banner 要用的展示字段
function toTaskView(task) {
  // payload 里带着 project_id / episode_id，详情页和分集页靠它过滤出「这一集的任务」
  const payload = task.payload || {};
  const percent = clampPercent(task.progress);
  // 整集导出是一次性长跑（ffmpeg 重编码），progress 全程停在 0 —— 显示「0%」像卡住了，
  // 换成「拼接中」更符合实际观感
  const waiting = WAITING_STATUSES.indexOf(task.status) >= 0;
  const label = taskLabel(task.domain, task.task_type);
  let percentText = percent + '%';
  if (task.task_type === 'export_episode') {
    percentText = waiting ? '排队中' : '拼接中';
  } else if (waiting && !percent) {
    percentText = '等待中';
  }
  const stage = String(task.stage || '').trim();
  return {
    id: task.id,
    label: label,
    // banner 标题：「出片 · 进行中」「剧本分析 · 排队中」
    title: label + (waiting ? ' · 排队中' : ' · 进行中'),
    status: task.status,
    progress: percent,
    percentText: percentText,
    progressStyle: 'width: ' + percent + '%;',
    stage: stage.length > 40 ? stage.slice(0, 40) + '…' : stage,
    error: task.error || '',
    projectId: payload.project_id || '',
    episodeId: payload.episode_id || '',
  };
}

module.exports = {
  mediaURL: mediaURL,
  taskLabel: taskLabel,
  clampPercent: clampPercent,
  timeAgo: timeAgo,
  toTaskView: toTaskView,
};
