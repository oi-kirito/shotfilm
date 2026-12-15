/* q1125j：「生成分镜」旁的「从头拆（丢掉已拆好的段）」勾选。
   只在这一集有能接着用的拆镜断点时显示（上次拆到一半失败、24 小时内）。默认不勾 = 接着拆没拆完的段；
   勾上后这次请求带 from_scratch=true，后端先清掉断点再整集重拆。 */
export default function StoryboardRestartToggle({
  done,
  total,
  checked,
  disabled = false,
  onChange,
}: {
  /** 已拆好、会被沿用的段数 */
  done: number
  /** 总段数（拿不到为 0） */
  total: number
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  const kept = total > 0 ? `${done}/${total}` : String(done)
  const hint = `上次拆到一半失败，已拆好的 ${kept} 段保留着。不勾：接着拆没拆完的段；勾上：丢掉这 ${done} 段，整集从头重拆（会重新消耗文本模型额度）`
  return (
    <label className={`sh-sb-restart${checked ? ' on' : ''}`} title={hint}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.currentTarget.checked)} />
      <span>从头拆（丢掉已拆好的段）</span>
      <small>已保留 {kept} 段，勾上会整集重拆</small>
    </label>
  )
}
