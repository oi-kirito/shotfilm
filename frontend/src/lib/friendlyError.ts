/**
 * 把后端 / 上游返回的技术报错翻成用户看得懂的中文，并给出「去哪儿修」的入口。
 *
 * 新电脑常见的几类前置条件缺失：没配模型 Key、ARK_MOCK 演示模式、没加 ComfyUI、本机没有 ffmpeg（用户定了不装，只说明做不了）。
 * 以前这些报错要么是英文（「上游 404：404 page not found」），要么指向不存在的菜单
 * （「账号设置 → 模型」），用户不知道该点哪里。这里统一改写，调用方按 fix 显示按钮。
 */
import type { SettingsSection } from './settingsEvents'
import { taskFailureOf } from './taskFailure'

export type ErrorFix =
  | { kind: 'settings'; section: SettingsSection; label: string }
  | { kind: 'assets'; label: string }

export type FriendlyError = {
  /** 给用户看的一句话 */
  text: string
  /** 原始报错（放进 title 里，方便排查） */
  raw: string
  fix?: ErrorFix
  /** 后端写好的「下一步怎么做」（task.result.failure.next_step），只有 taskFriendlyError 会填 */
  nextStep?: string
}

const MODELS_FIX: ErrorFix = { kind: 'settings', section: 'models', label: '去「服务与模型」' }
const COMFY_FIX: ErrorFix = { kind: 'settings', section: 'comfy', label: '去 ComfyUI 设置' }

/* q1126u：说明里提到「服务与模型」时补一句入口在哪——设置弹窗要从右上角「◎ 模型服务」打开，
   新手只看到「服务与模型」四个字找不到地方 */
const MODELS_ENTRY_HINT = '（点右上角「◎ 模型服务」打开）'

export function friendlyError(input: unknown): FriendlyError {
  const out = friendlyErrorBase(input)
  if (out.fix?.kind !== 'settings' || !out.text.includes('「服务与模型') || out.text.includes('◎ 模型服务')) return out
  /* 只在第一次提到的地方补：「服务与模型」（点右上角「◎ 模型服务」打开）里… */
  return { ...out, text: out.text.replace(/「服务与模型[^」]*」/, (hit) => `${hit}${MODELS_ENTRY_HINT}`) }
}

function friendlyErrorBase(input: unknown): FriendlyError {
  const raw = String(
    input instanceof Error ? input.message : typeof input === 'string' ? input : input ?? '',
  ).trim()
  const lower = raw.toLowerCase()
  if (!raw) return { text: '操作失败，请稍后重试', raw }

  if (/ffmpeg|ffprobe/i.test(raw)) {
    /* 用户定了本机不装 ffmpeg：只说明做不了，不引导安装。新后端的说明（「本机没有可用的 ffmpeg…」）原样用 */
    return {
      text: /本机没有可用的\s*ffmpeg/i.test(raw) && !/安装|install/i.test(raw)
        ? raw
        : '本机没有视频处理组件（ffmpeg），这个功能暂时用不了；其他功能不受影响。',
      raw,
    }
  }
  if (/演示素材|演示模式|ark_mock|mock_mode/i.test(raw)) {
    return {
      text: '当前是演示模式（没接入真实模型），这一步需要真实的文本模型。请在「服务与模型」里填好 API Key，再把 backend\\.env 里的 ARK_MOCK 改成 false 并重启后端。',
      raw,
      fix: MODELS_FIX,
    }
  }
  if (/没有可用的\s*video_generation\s*模型|没有可用的视频模型|视频模型不可用|目标视频模型不可用/i.test(raw)) {
    return {
      text: '还没有可用的视频模型。请在「服务与模型」里配置视频模型的 API Key，或添加 ComfyUI 实例并导入视频工作流。',
      raw,
      fix: MODELS_FIX,
    }
  }
  if (/没有可用的\s*image_generation\s*模型|没有可用的图(片|像)模型/i.test(raw)) {
    return { text: '还没有可用的图像模型，请先在「服务与模型」里配置。', raw, fix: MODELS_FIX }
  }
  if (/没有可用的\s*text_generation\s*模型|没有可用的文本模型/i.test(raw)) {
    return { text: '还没有可用的文本模型，请先在「服务与模型」里填好 API Key。', raw, fix: MODELS_FIX }
  }
  if (/没有可用的\s*\w+\s*模型/.test(raw)) {
    return { text: '这一步需要的模型还没配置，请先在「服务与模型」里添加。', raw, fix: MODELS_FIX }
  }
  if (/comfy/i.test(raw) && /(地址为空|没有在线|实例|连接|connect|refused|timeout|unreachable|选择.*工作流|工作流不存在)/i.test(raw)) {
    return {
      text: /工作流/.test(raw) && !/实例|地址|在线/.test(raw)
        ? '还没有选可用的 ComfyUI 工作流，请在「服务与模型 → ComfyUI」里导入工作流，再在视频模型里选它。'
        : 'ComfyUI 机器连不上：云机可能关机了，或者地址变了。请到「服务与模型 → ComfyUI」看一眼：显示「云机已关机」就点卡片上的「开机」，开好后点「测试连接」；还没有机器就先添加一台。',
      raw,
      fix: COMFY_FIX,
    }
  }
  if (/api ?key|unauthori[sz]ed|invalid.*key|\b401\b|\b403\b|鉴权|未授权/i.test(raw)) {
    return { text: '模型服务的 API Key 没填或无效，请到「服务与模型」里检查。', raw, fix: MODELS_FIX }
  }
  if (/上游\s*404|404 page not found|not found/i.test(raw) && !/[分镜片段素材项目任务]\S*不存在/.test(raw)) {
    return {
      text: '模型服务返回 404：接口地址不对，或这个模型在该渠道没有开通。请到「服务与模型」检查渠道地址和模型名。',
      raw,
      fix: MODELS_FIX,
    }
  }
  if (/上游不认这个模型/.test(raw)) return { text: raw, raw, fix: MODELS_FIX }
  if (/接收上游文本流失败|all connection attempts failed/i.test(raw)) {
    return {
      text: '连不上文本模型：通常是网络或模型服务临时不通，稍等片刻重试即可；反复失败再检查「服务与模型」里的地址和网络。',
      raw,
      fix: MODELS_FIX,
    }
  }
  /* r04：后端代码更新后没重启，常见 ImportError / cannot import name，原文是一长串 Python 路径 */
  if (/importerror|modulenotfounderror|cannot import name|no module named/i.test(raw)) {
    return {
      text: '后端程序文件对不上（多半是代码刚更新、后端还没重启）。请双击 _check_and_run.cmd 重启后端后再重试。',
      raw,
    }
  }
  if (/timed? ?out|timeout|超时/i.test(raw)) {
    /* q1126z：后端已经用中文写清是哪一步超时的（如「云机开机超时…」「等了 30 分钟还没出片」），原样给人看；
       原来一律换成「模型服务响应超时」，云机、ComfyUI 的超时也被说成模型服务的问题 */
    if (/[\u4e00-\u9fff]/.test(raw) && !/timed? ?out|timeout/i.test(raw)) return { text: raw, raw }
    return { text: '模型服务响应超时，请稍后重试；一直超时的话检查网络或换一个模型。', raw }
  }
  if (/failed to fetch|networkerror|econnrefused|load failed/i.test(lower)) {
    return { text: '连不上后端服务：请确认后端（端口 8100）正在运行，没开的话双击 _check_and_run.cmd 启动。', raw }
  }
  if (/参考图|素材图/.test(raw) && /(没有|缺少|缺|需要)/.test(raw)) {
    return { text: raw, raw, fix: { kind: 'assets', label: '去补齐素材图' } }
  }
  if (/(去|到)(「|“)?(设置|账号设置|后台).{0,12}(模型|渠道|通道)/.test(raw)) {
    return { text: raw.replace(/「?账号设置 → 模型[^」]*」?|后台/g, '「服务与模型」'), raw, fix: MODELS_FIX }
  }
  /* 纯英文的技术报错：前面加一句中文说明，原文留着方便排查 */
  if (!/[\u4e00-\u9fff]/.test(raw)) return { text: `操作失败：${raw}`, raw }
  return { text: raw, raw }
}

/**
 * 任务失败的说明：有 task.result.failure（后端写好的原因 + 下一步）就优先用它，
 * 没有（老任务 / 后端没重启）就和 friendlyError(task.error) 一样。
 * text 里会带上「下一步：…」，nextStep 单独也给一份。
 */
export function taskFriendlyError(
  task: { error?: string | null; result?: Record<string, unknown> | null } | null | undefined,
): FriendlyError {
  const failure = taskFailureOf(task)
  const base = friendlyError(task?.error || failure?.reason || '')
  if (!failure) return base
  const reason = failure.reason && /[\u4e00-\u9fff]/.test(failure.reason) && !/安装\s*ffmpeg/i.test(failure.reason)
    ? failure.reason
    : base.text
  const next = failure.nextStep
  if (!next) return { ...base, text: reason }
  return { ...base, text: `${reason.replace(/[。；;，,\s]+$/, '')}。下一步：${next}`, nextStep: next }
}
