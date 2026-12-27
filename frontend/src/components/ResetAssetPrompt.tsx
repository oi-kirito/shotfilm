import { useAsk } from '../lib/store'

export default function ResetAssetPrompt({ disabled, onReset }: {
  disabled: boolean
  onReset: () => void
}) {
  const ask = useAsk()
  return (
    <button type="button" disabled={disabled} aria-label="恢复自动提示词"
      title="根据当前描述和项目风格重新生成提示词，保留现有图片"
      onClick={async () => {
        if (await ask.confirm({
          title: '恢复自动提示词？',
          body: '将按当前素材描述和项目风格替换自定义提示词。现有图片会保留，不会自动出图。',
          okText: '恢复自动',
        })) onReset()
      }}>
      恢复自动
    </button>
  )
}
