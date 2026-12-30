import { useEffect, useRef, useState } from 'react'
import { get, mediaUrl, patch } from '../lib/api'
import { isChenyuT8, T8_RATIOS, T8_RESOLUTIONS, videoResolution } from '../lib/chenyuT8'
import { registerExternalPlayer, stopVoice } from '../lib/voicePlayer'
import { useToast } from '../lib/store'
import { friendlyError } from '../lib/friendlyError'
import type { Project, Voice, VoicesOut } from '../lib/types'
import {
  DEFAULT_STYLE_KEY,
  RATIOS,
  RESOLUTIONS,
  SHOT_TIERS,
  STYLE_GROUPS,
  styleGroupLabel,
  styleGroupTitle,
  inStyleGroup,
  STYLE_PRESETS,
  ratioLabel,
  projectRatio,
  prodStyleForStyleKey,
  styleByKey,
  effectiveStyleInfo,
  type StyleSource,
} from '../lib/comic'
import Modal from './Modal'
import ModelPicker from './ModelPicker'
import ChipSelect from './ChipSelect'
import VoicePickerModal from './VoicePickerModal'
import { useProjectTypes } from '../lib/useProjectTypes'
import './ComicSettingsModal.d06.css'

type SettingsPatch = {
  config?: Record<string, unknown>
  type?: string
  shot_tier?: number
  prod_style?: string
}

/**
 * 项目设置：题材 / 分镜档位 / 画面风格 / 画幅 / 出片分辨率 / 生图模型 / 视频模型。
 *
 * 列表页的卡片菜单和工作台里都要用 —— 列表页点「项目设置」就地弹这个框，
 * 不再跳进工作台（以前是 nav(`/comic/${id}?settings=1`)，进去又退回来很烦）。
 * 改动即时 PATCH 到项目 config，没有「保存」按钮。
 */
export default function ComicSettingsModal({
  project,
  open,
  focusField,
  onClose,
  onSaved,
  onResetSheet,
}: {
  project: Project | null
  open: boolean
  /** 外面点了「识别题材」提示进来的：打开后把这一项滚到眼前、轻轻闪一下 */
  focusField?: string | null
  onClose: () => void
  /** PATCH 成功后回传最新项目，父级拿它刷新列表 / 工作台状态 */
  onSaved?: (p: Project) => void
  onResetSheet?: () => void
}) {
  const toast = useToast()
  const typeOptions = useProjectTypes()
  /* 设置写入串行链：config 在后端是「读-改-写」合并的：两个 PATCH 并发时会各自基于
     同一份旧快照回写，后提交的把先提交的键吃掉（实测：改完分辨率再改风格，刷新后分辨率
     回到 720p）。后端已加行锁，这里再把请求串成一条链，从源头保证先后顺序。 */
  const chain = useRef<Promise<void>>(Promise.resolve())
  /* 仅回显尚未完成的改动。较早的请求失败时，后面排队的选择仍然生效。 */
  const [pending, setPending] = useState<{ pid: string; body: SettingsPatch }[]>([])
  const [finishFor, setFinishFor] = useState<string | null>(null)
  const [videoSpecs, setVideoSpecs] = useState<Record<string, string[] | number[]>>({})
  const [styleCat, setStyleCat] = useState<string>('全部')
  /* 风格有 100 多个：网格单独滚动，打开时把当前选中的滚到眼前 */
  const styleGridRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const t = window.setTimeout(() => {
      styleGridRef.current?.querySelector<HTMLElement>('.sf-style-card.on')?.scrollIntoView({ block: 'nearest' })
    }, 60)
    return () => window.clearTimeout(t)
  }, [open, styleCat])
  /* 11-30：从「识别题材」提示点进来时，把题材这一项滚到眼前并闪一下，不然这一项排在
     第 9 位，用户进来还要自己往下翻才能找到。闪完把自己的 class 摘掉，不占着常驻样式。 */
  const typeFieldRef = useRef<HTMLDivElement>(null)
  const [typeFieldFlash, setTypeFieldFlash] = useState(false)
  useEffect(() => {
    if (!open || focusField !== 'type') return
    const t = window.setTimeout(() => {
      typeFieldRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      setTypeFieldFlash(true)
    }, 80)
    const clear = window.setTimeout(() => setTypeFieldFlash(false), 1800)
    return () => { window.clearTimeout(t); window.clearTimeout(clear) }
  }, [open, focusField])
  /* 回传 H3 工作流 id 或 API 模型标识，包含跟随默认模型的情况 */
  const [h3Workflow, setH3Workflow] = useState<string | null>(null)
  const local: Record<string, unknown> = {}
  let typeValue = project?.type ?? ''
  let shotTierValue = project?.shot_tier ?? 10
  for (const { pid, body } of pending) {
    if (pid !== project?.id) continue
    Object.assign(local, body.config)
    typeValue = body.type ?? typeValue
    shotTierValue = body.shot_tier ?? shotTierValue
  }

  const savingImage = 'image_model' in local
  function finish() {
    if (savingImage && project) setFinishFor(project.id)
    else onClose()
  }
  useEffect(() => {
    if (!finishFor || savingImage) return
    setFinishFor(null)
    if (open && finishFor === project?.id) onClose()
  }, [finishFor, savingImage, open, project?.id, onClose])

  const cfg = { ...((project?.config || {}) as Record<string, unknown>), ...local }
  /* 打磨12：没存 style_key 的老项目，后端用的是默认国漫（真人写实项目才是电影级写实），
     原来这里一律回退成「电影级写实」并把那张卡标成选中，和实际出图对不上 */
  const styleKey = (cfg.style_key as string) || (project?.prod_style === 'realistic' ? DEFAULT_STYLE_KEY : '')
  /* 出图真正用的风格词：老项目存的旧预设词后端会自动换成最新版，这里显示换完的；
     刚点过风格卡（本地回显还没回来）时不用接口里旧的 style_effective */
  const styleEdited = 'style_key' in local || 'style_prompt' in local || 'style_negative' in local
  const eff = effectiveStyleInfo(
    cfg,
    project?.prod_style,
    styleEdited ? undefined : (project as unknown as Record<string, unknown> | null)?.style_effective,
  )
  const canRestoreStyle = !!eff.preset && (eff.promptSource === 'custom' || eff.negativeSource === 'custom')
  const ratio = projectRatio(cfg)
  const textModel = (cfg.text_model as string) || ''
  const imageModel = (cfg.image_model as string) || ''
  const videoModel = (cfg.video_model as string) || ''
  const effectiveVideoModel = videoModel || h3Workflow || ''
  const t8 = isChenyuT8(effectiveVideoModel)
  const resolution = videoResolution(effectiveVideoModel, cfg)
  // 旧项目的 U24 快速模式仍可使用小于 10 秒的自定义档位。
  const legacyShortTier = videoModel.startsWith('__comfy_workflow__:') && cfg.h3_prompt_mode === 'fast' && shotTierValue < 10
  const fixedH3Tier = t8 || (h3Workflow && !legacyShortTier)
  /* 11-24：旁白音色（config.narrator_voice_key）。没设时出片用内置中性旁白音色 narrator */
  const [voices, setVoices] = useState<Voice[]>([])
  const [voiceGroups, setVoiceGroups] = useState<string[] | undefined>(undefined)
  const [narratorPickOpen, setNarratorPickOpen] = useState(false)
  useEffect(() => {
    if (!open || !project?.id || voices.length) return
    let stop = false
    get<VoicesOut>(`/projects/${project.id}/voices`)
      .then((out) => {
        if (stop) return
        setVoices(out.items || [])
        setVoiceGroups(out.groups)
      })
      .catch(() => undefined)
    return () => { stop = true }
  }, [open, project?.id, voices.length])
  const narratorKey = String(cfg.narrator_voice_key || '')
  const narratorVoice = voices.find((item) => item.key === (narratorKey || 'narrator'))
  const narratorAudio = useRef<HTMLAudioElement | null>(null)
  const [narratorPlaying, setNarratorPlaying] = useState(false)
  useEffect(() => {
    if (open) return
    narratorAudio.current?.pause()
    setNarratorPlaying(false)
  }, [open])
  /* q1125h：和素材卡 / 选音色弹窗的试听共用「同一时间只响一个」：别处开始播，这里就停 */
  useEffect(() => {
    if (!open) return
    return registerExternalPlayer(() => {
      narratorAudio.current?.pause()
      setNarratorPlaying(false)
    })
  }, [open])
  function playNarrator() {
    const url = narratorVoice?.sample_url
    if (!url) return
    if (narratorPlaying) {
      narratorAudio.current?.pause()
      setNarratorPlaying(false)
      return
    }
    narratorAudio.current?.pause()
    stopVoice()
    /* q1125h：样音地址是 voice_samples/… 这种相对路径，直接 new Audio(url) 会按当前页面地址拼（/comic/voice_samples/…）播不出来；
       和选音色弹窗一样走 mediaUrl。只播内置样音，不调 TTS */
    const audio = new Audio(mediaUrl(url))
    narratorAudio.current = audio
    audio.onended = () => setNarratorPlaying(false)
    audio.onerror = () => setNarratorPlaying(false)
    void audio.play().then(() => setNarratorPlaying(true)).catch(() => setNarratorPlaying(false))
  }

  const supportsThirtySeconds = videoSpecs.duration?.some((value) => Number(value) === 30)
  const shotTiers = supportsThirtySeconds || shotTierValue === 30
    ? [...SHOT_TIERS, 30]
    : SHOT_TIERS

  /* body 是完整请求体：config 内的键与顶层列（prod_style / shot_tier）都串在同一条链上 */
  function send(body: SettingsPatch) {
    if (!project) return
    const pid = project.id
    const change = { pid, body }
    setPending((prev) => [...prev, change])
    const run = chain.current.then(async () => {
      try {
        const out = await patch<{ project: Project }>(`/projects/${pid}`, body)
        onSaved?.(out.project)
      } catch (e) {
        if (body.config && 'image_model' in body.config) setFinishFor(null)
        toast.err(`这项设置没保存上：${friendlyError(e).text}`)
      } finally {
        setPending((prev) => prev.filter((item) => item !== change))
      }
    })
    chain.current = run
  }

  /* config 里的键：先本地回显，再进串行链 */
  function save(patchCfg: Record<string, unknown>) {
    send({ config: patchCfg })
  }

  /* 画面风格是唯一入口：制作风格（3d / realistic）由它推导，跟着同一条 PATCH 落库 */
  function saveStyle(s: (typeof STYLE_PRESETS)[number]) {
    const body = {
      style_key: s.key,
      style_prompt: s.prompt,
      style_negative: s.negative,
    }
    send({ config: body, prod_style: prodStyleForStyleKey(s.key) })
  }

  return (
    <Modal
      open={open}
      title="项目设置"
      sub={savingImage ? '正在保存生图模型…' : '改动会自动保存，改完点「完成」就行'}
      onClose={finish}
      footer={
        <button className="sf-btn primary" onClick={finish} disabled={!!finishFor}>
          {finishFor ? '保存后关闭' : '完成'}
        </button>
      }
    >
      <div className="sf-field">
        <label className="sf-label">
          画面风格
          {styleByKey(styleKey) ? (
            <span className="sf-style-current">
              {' '}· 当前：{styleByKey(styleKey)?.label}{eff.promptSource === 'custom' ? '（描述改过）' : ''}
            </span>
          ) : (
            <span className="sf-style-current">
              {' '}· 当前：{eff.promptSource === 'default' ? '默认国漫（还没选风格）' : '自定义风格'}
            </span>
          )}
        </label>
        <div className="sf-cats sf-mb">
          {STYLE_GROUPS.map((c) => (
            <button
              key={c}
              type="button"
              className={`sf-cat${styleCat === c ? ' on' : ''}`}
              aria-pressed={styleCat === c}
              title={styleGroupTitle(c)}
              onClick={() => setStyleCat(c)}
            >
              {styleGroupLabel(c)}
            </button>
          ))}
        </div>
        <div className="sf-style-grid sf-style-grid-scroll" ref={styleGridRef}>
          {STYLE_PRESETS.filter((s) => inStyleGroup(s, styleCat)).map((s) => (
            <button
              key={s.key}
              type="button"
              className={`sf-style-card${styleByKey(styleKey)?.key === s.key ? ' on' : ''}`}
              title={s.label}
              onClick={() => saveStyle(s)}
            >
              <img src={s.thumb} alt={s.label} loading="lazy" decoding="async" />
              <span className="lb">{s.label}</span>
            </button>
          ))}
        </div>
        <div className="sf-hint-d06" style={{ marginTop: 8 }}>
          风格描述：{styleSourceText(eff.promptSource)} · 要避免的画面：{styleSourceText(eff.negativeSource)}
        </div>
        <details style={{ marginTop: 6 }}>
          <summary style={{ cursor: 'pointer', fontSize: 12, color: '#9a9aa5' }}>更多：看出图时实际用的文字</summary>
          <div style={{ marginTop: 6, padding: '8px 10px', borderRadius: 10, border: '1px solid #2e2e36',
            background: '#16161b', fontSize: 12, lineHeight: 1.6, display: 'grid', gap: 8 }}>
            <div>
              <b>风格描述</b>
              <span style={{ color: '#9a9aa5' }}> · {styleSourceText(eff.promptSource)}</span>
              <div style={{ color: '#c9c9d1', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{eff.prompt}</div>
            </div>
            <div>
              <b>要避免的画面</b>
              <span style={{ color: '#9a9aa5' }}> · {styleSourceText(eff.negativeSource)}</span>
              <div style={{ color: '#c9c9d1', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                {eff.negative || '这个项目没单独设置，出图时用通用的一套（低质量、模糊、水印、多余手指等）。'}
              </div>
            </div>
            {canRestoreStyle && eff.preset ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <button type="button" className="sf-btn sm" onClick={() => eff.preset && saveStyle(eff.preset)}>
                  恢复成「{eff.preset.label}」原文
                </button>
                <span style={{ color: '#9a9aa5' }}>只改设置，不会自动重出图，不花钱；之后新出的图按预设原文来。</span>
              </div>
            ) : null}
          </div>
        </details>
      </div>
      <div className="sf-field">
        <label className="sf-label">画幅</label>
        <ChipSelect
          value={ratio}
          options={RATIOS.filter((r) => !t8 || T8_RATIOS.includes(r)).map((r) => ({ value: r, label: ratioLabel(r) }))}
          onChange={(v) => save({ aspect_ratio: v })}
        />
        <div className="sf-hint-d06">成片的横竖比例。改了以后新出的图和片段按新比例，已经出好的不会变；同一集中途改比例，前后画面会对不上。</div>
      </div>
      <div className="sf-field">
        <label className="sf-label">出片分辨率</label>
        <ChipSelect
          value={resolution}
          options={(t8 ? T8_RESOLUTIONS : RESOLUTIONS).map((r) => ({ value: r, label: r.toUpperCase() }))}
          onChange={(v) => save(t8 ? { chenyu_t8_resolution: v } : { resolution: v })}
        />
        <div className="sf-hint-d06">{t8
          ? '晨羽 T8 支持横屏或竖屏。试片可选 480P，高清选 768P。'
          : '越高越清楚，但出片更慢、一般也更贵。可以先用 720P 看效果，满意了再调高。'}</div>
      </div>
      {h3Workflow && (
        <div className="sf-field">
          <label className="sf-label">提示词方式</label>
          <ChipSelect
            value={String(cfg.h3_prompt_mode || 'official') === 'fast' ? 'fast' : 'official'}
            options={[
              { value: 'official', label: '官方模式', meta: '每个片段单独让文本模型写一篇长英文稿：慢一些，文本模型的花费也多一些，出片效果最接近官方 15 秒六段式' },
              { value: 'fast', label: '快速', meta: '按固定模板拼出英文稿：快，花费少' },
            ]}
            onChange={(v) => save({ h3_prompt_mode: v })}
          />
          <div className="sf-hint-d06">{t8
            ? '沿用 U24 的 H3 提示词，关闭平台扩写。最多 9 张图和 3 段音频，使用音频需配图。接戏帧占 1 张参考图，不支持指定尾帧和参考视频。'
            : 'H3 视频模型共用 U24 的提示词规则，默认使用官方模式。'}</div>
        </div>
      )}
      <div className="sf-field">
        <label className="sf-label">旁白音色</label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: '1 1 220px',
            padding: '8px 10px', borderRadius: 10, border: '1px solid #2e2e36', background: '#16161b' }}>
            <span aria-hidden="true" style={{ width: 30, height: 30, flex: 'none', display: 'grid', placeItems: 'center',
              borderRadius: '50%', background: narratorVoice?.accent || '#3a3a44', fontSize: 15 }}>
              {narratorVoice?.emoji || '🎙'}
            </span>
            <span style={{ minWidth: 0 }}>
              <b style={{ display: 'block', fontSize: 13 }}>
                {narratorVoice?.name || (narratorKey || '中性旁白')}
                {!narratorKey ? <span style={{ fontWeight: 400, color: '#9a9aa5' }}> · 默认</span> : null}
              </b>
              <span style={{ display: 'block', fontSize: 11.5, color: '#9a9aa5', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {narratorVoice?.desc || '画外旁白统一用这个声音'}
              </span>
            </span>
          </div>
          <button type="button" className="sf-btn sm" disabled={!narratorVoice?.sample_url} title={narratorVoice?.sample_url ? undefined : '这个音色没有试听样本'} onClick={playNarrator}>
            {narratorPlaying ? '停止' : '试听'}
          </button>
          <button type="button" className="sf-btn sm" disabled={!voices.length} title={voices.length ? undefined : '音色列表还没加载出来，稍等或刷新页面'} onClick={() => {
            narratorAudio.current?.pause()
            setNarratorPlaying(false)
            setNarratorPickOpen(true)
          }}>更换…</button>
          {narratorKey ? (
            <button type="button" className="sf-btn sm" onClick={() => save({ narrator_voice_key: '' })}>恢复默认</button>
          ) : null}
        </div>
        <div className="sf-hint-d06">
          这个项目所有片段的画外旁白都用这一个声音。改了之后，已出的片段要重新出片才会换声音。
          {/* q1126u：音色列表没读出来时「更换…」是灰的，原因原来只在悬停提示里 */}
          {!voices.length ? '（音色列表还没读出来，「更换…」暂时点不了；等几秒，一直这样就刷新页面。）' : ''}
        </div>
        <VoicePickerModal
          open={narratorPickOpen}
          voices={voices}
          groups={voiceGroups}
          value={narratorKey || 'narrator'}
          title="选择旁白音色"
          sub="所有片段的画外旁白都用这一个声音，试听后确认"
          confirmText="用作旁白"
          onClose={() => setNarratorPickOpen(false)}
          onConfirm={(key) => save({ narrator_voice_key: key === 'narrator' ? '' : key })}
        />
      </div>
      <div className="sf-field">
        <label className="sf-label">文本模型</label>
        <ModelPicker
          scene="text_generation"
          value={textModel}
          autoDefault={false}
          onChange={(v) => save({ text_model: v })}
        />
        <div className="sf-hint-d06">写剧本、拆分镜、写提示词用的模型。不选就按右上角「◎ 模型服务」里的默认设置。</div>
      </div>
      <div className="sf-field">
        <label className="sf-label">生图模型</label>
        <ModelPicker
          scene="image_generation"
          value={imageModel}
          includeComfyWorkflows
          autoDefault="scene"
          preserveUnavailable
          onChange={(v) => save({ image_model: v })}
        />
        {onResetSheet && <div className="sf-hint-d06">角色单独使用本地 Krea2。
          <button type="button" className="sf-btn" onClick={onResetSheet}>角色也用项目模型</button>
        </div>}
        <div className="sf-hint-d06">给角色、场景、道具和首帧出图用的模型，也可以选导入的 ComfyUI 出图工作流。不选就按「◎ 模型服务」里的默认设置。</div>
      </div>
      <div className="sf-field">
        <label className="sf-label">视频模型</label>
        <ModelPicker
          scene="video_generation"
          value={videoModel}
          includeComfyWorkflows
          autoDefault={false}
          onSpecs={setVideoSpecs}
          onH3ReferenceWorkflow={setH3Workflow}
          onChange={(v) => save({ video_model: v })}
        />
        <div className="sf-hint-d06">出片用的模型或 ComfyUI 工作流。换了以后只影响之后出的片，已经出好的片段要重新出片才会变。</div>
      </div>
      <div className={`sf-field${typeFieldFlash ? ' sf-field-flash' : ''}`} ref={typeFieldRef}>
        <label className="sf-label">题材</label>
        <ChipSelect
          value={typeValue}
          options={[
            ...(typeValue && !typeOptions.some((o) => o.key === typeValue)
              ? [{ value: typeValue, label: `${typeValue}（历史值）` }]
              : []),
            ...typeOptions.map((t) => ({ value: t.key, label: t.label })),
          ]}
          onChange={(v) => send({ type: v })}
        />
        <div className="sf-hint-d06">决定 AI 写剧本、拆分镜时套哪一类写法。新项目会按故事内容自动归类，一般不用改。</div>
      </div>
      <div className="sf-field">
        <label className="sf-label">分镜档位（每个片段多长）</label>
        {fixedH3Tier ? (
          <div className="sf-hint-d06">
            {t8 ? '晨羽 T8' : 'H3'} 按 15 秒一段拆分，每段包含多个镜头。短稿不凑时长。已有片段需重拆才会改变。
          </div>
        ) : (
          <>
            <ChipSelect
              value={String(shotTierValue)}
              options={shotTiers.map((t) => ({
                value: String(t),
                label: t === 30 && !supportsThirtySeconds ? '30 秒（当前视频模型没写明支持，可能出不了）' : `${t} 秒`,
              }))}
              onChange={(v) => send({ shot_tier: Number(v) })}
            />
            <div className="sf-hint-d06">改了以后，重新拆分镜时才按新时长拆。已经拆好的片段不会自动变。</div>
          </>
        )}
      </div>
      <div className="sf-hint">这些设置影响后续所有出图 / 出片；已生成的内容不会自动重做。</div>
    </Modal>
  )
}

/** 打磨12：风格词来源的大白话说明（设置弹窗里用） */
function styleSourceText(source: StyleSource): string {
  switch (source) {
    case 'preset':
      return '跟随预设'
    case 'upgraded':
      return '跟随预设（项目里存的是旧版文字，出图时自动用预设最新版）'
    case 'custom':
      return '已自定义'
    case 'default':
      return '没选风格，用默认的国漫风格'
    default:
      return '没单独设置，出图时用通用的一套'
  }
}
