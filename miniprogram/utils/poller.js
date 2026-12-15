// 轮询未完成任务。
//
// 小程序的 wx.request 超时上限是 60 秒，所以后端那套「同步等 1800 秒」的整集导出
// 在这里必然超时。小程序的正确姿势是：提交任务 → 轮询 /tasks/active 拿进度。
// 这个 helper 把定时器和页面生命周期绑在一起，页面隐藏/卸载时必须 stop。

const { request } = require('./api');
const { toTaskView } = require('./format');

const INTERVAL = 8000;

function createPoller(onUpdate) {
  let timer = null;
  let stopped = true;

  let generation = 0;
  let inFlight = false;

  function tick() {
    if (stopped || inFlight) return;
    const current = generation;
    inFlight = true;
    request({ path: '/tasks/active' })
      .then(function (payload) {
        const items = (payload && payload.items) || [];
        const views = [];
        for (let i = 0; i < items.length; i++) {
          views.push(toTaskView(items[i]));
        }
        if (!stopped && current === generation) {
          onUpdate(views);
        }
      })
      .catch(function () {
        // 轮询失败不打断页面，下一轮再试；真正的请求错误由页面自己的加载流程反馈
      })
      .then(function () {
        inFlight = false;
        if (!stopped) timer = setTimeout(tick, current === generation ? INTERVAL : 0);
      });
  }

  return {
    start: function () {
      if (!stopped) {
        return;
      }
      stopped = false;
      tick();
    },
    stop: function () {
      generation++;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

// 单个任务的等待：/tasks/active 只返回未完成的、也拿不到 result，
// 所以「提交一个任务然后等它的产物」必须按 id 拉 /tasks/{id}。
//
// 注意后端有些任务（整集导出）是一次性长跑，progress 全程停在 0，
// 界面别把「0%」当成没开始 —— 用 stage 文案 + 转圈提示更诚实。
// 后端还没结束的状态（models/task.py 的 ACTIVE_STATUSES）。以前漏了 leased（已领取、马上开跑），
// 任务刚被领走那一下轮询到就会被当成「任务失败（leased）」。queued / requeued 是兼容老后端的写法。
const PENDING_STATUSES = ['pending', 'leased', 'running', 'awaiting_poll', 'queued', 'requeued'];

function watchTask(taskId, handlers) {
  const opts = handlers || {};
  const onUpdate = opts.onUpdate || function () {};
  const onDone = opts.onDone || function () {};
  const onFail = opts.onFail || function () {};
  const interval = opts.interval || 4000;
  // 长任务兜底：导出最慢能跑十几分钟，超过这个时间就当超时，别无限轮询
  const deadline = Date.now() + (opts.timeout || 20 * 60 * 1000);

  let timer = null;
  let stopped = false;

  function stop() {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function tick() {
    if (Date.now() > deadline) {
      stop();
      onFail({ message: '等待超时，任务可能还在后台跑，稍后刷新看看' });
      return;
    }

    request({ path: '/tasks/' + taskId })
      .then(function (payload) {
        if (stopped) {
          return;
        }
        const task = (payload && payload.task) || {};
        const status = task.status || '';

        onUpdate({
          status: status,
          progress: Number(task.progress) || 0,
          stage: task.stage || '',
          error: task.error || '',
        });

        if (status === 'succeeded') {
          stop();
          onDone(task.result || {}, task);
          return;
        }
        if (PENDING_STATUSES.indexOf(status) === -1) {
          stop();
          if (status === 'canceled') {
            onFail({ message: '任务已取消' });
            return;
          }
          onFail({ message: task.error || '任务没跑成，稍后再试一次' });
        }
      })
      .catch(function () {
        // 单次网络抖动不算失败，下一轮再试
      })
      .then(function () {
        if (!stopped) timer = setTimeout(tick, interval);
      });
  }

  tick();

  return { stop: stop };
}

module.exports = { createPoller: createPoller, watchTask: watchTask };
