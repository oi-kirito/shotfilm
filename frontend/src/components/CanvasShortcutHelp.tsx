/**
 * 画布快捷键帮助（11-25 打磨 4）。按 ? 或 Shift+/ 打开（光标在输入框里时不触发），工具栏「?」按钮也能打开，Esc 关闭。
 * 下面每一条都对着代码里实际的按键处理核对过（ProjectCanvas handleShortcut / 粘贴监听、BeefCanvas 平移 / 框选 / 拖动 / 滚轮、
 * 文本节点、@ 引用、节点改名、AI 助手输入框、全屏看图、标注编辑器、添加节点菜单）。改了按键记得同步这里。
 */
import { useEffect, useRef } from 'react'

type ShortcutRow = { keys: string[][]; desc: string }
type ShortcutGroup = { title: string; note?: string; rows: ShortcutRow[] }

/** keys：外层是「或」，内层是同时按（例如 [['Ctrl', 'Shift', 'Z'], ['Ctrl', 'Y']]） */
export const CANVAS_SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: '常用',
    rows: [
      { keys: [['?'], ['Shift', '/']], desc: '打开这个快捷键帮助' },
      { keys: [['Ctrl', 'S']], desc: '立刻保存（画布平时会自动保存）' },
      { keys: [['Ctrl', 'Z']], desc: '撤销' },
      { keys: [['Ctrl', 'Shift', 'Z'], ['Ctrl', 'Y']], desc: '重做' },
      { keys: [['Esc']], desc: '取消正在进行的拖动、连线或框选。平时可关闭菜单、退出沉浸模式或取消选中' },
    ],
  },
  {
    title: '节点',
    rows: [
      { keys: [['/'], ['Ctrl', 'F']], desc: '展开节点栏并搜索，按 Enter 定位结果' },
      { keys: [['Tab']], desc: '在画布空白处打开添加菜单，输入类型后按 Enter 添加' },
      { keys: [['Ctrl', 'A']], desc: '全选节点' },
      { keys: [['Ctrl', 'C']], desc: '复制选中的节点' },
      { keys: [['Ctrl', 'X']], desc: '剪切选中的节点' },
      { keys: [['Ctrl', 'V']], desc: '粘贴：画布里复制的节点，或系统剪贴板里的图片 / 视频 / 音频 / 文字' },
      { keys: [['Ctrl', 'D']], desc: '复制所选节点，保留它们之间的连线' },
      { keys: [['Ctrl', 'G']], desc: '把选中的多个节点编组' },
      { keys: [['Ctrl', 'Shift', 'G']], desc: '解除选中的分组，保留并选中组内节点' },
      { keys: [['Delete'], ['Backspace']], desc: '删除选中的节点（选中的是连线时删连线）' },
      { keys: [['Ctrl', 'Backspace']], desc: '删除选中的节点' },
      { keys: [['Shift', '点击']], desc: '加选 / 取消选中一个节点' },
      { keys: [['Shift', '拖框']], desc: '在已选的基础上框选更多节点' },
      { keys: [['Alt', '拖动节点']], desc: '在松手的位置复制所选节点和内部连线' },
      { keys: [['Ctrl', '拖动节点']], desc: '临时不吸附网格、不对齐' },
      { keys: [['双击空白处']], desc: '添加节点' },
      { keys: [['Alt', 'Shift', 'F']], desc: '整理整张画布，可用 Ctrl+Z 撤销' },
    ],
  },
  {
    title: '视图',
    rows: [
      { keys: [['V']], desc: '选择工具（拖空白处是框选）' },
      { keys: [['H']], desc: '平移工具（拖动画布）' },
      { keys: [['空格', '拖动'], ['鼠标中键拖动']], desc: '临时平移画布' },
      { keys: [['鼠标滚轮'], ['Ctrl', '滚轮'], ['触控板双指捏合']], desc: '缩放画布' },
      { keys: [['触控板双指滑动']], desc: '平移画布' },
      { keys: [['Shift', '滚轮']], desc: '左右平移画布' },
      { keys: [['F']], desc: '适应画布（所有节点都放进视野）' },
      { keys: [['Shift', 'F']], desc: '定位选中节点，支持多选' },
      { keys: [['M']], desc: '显示 / 隐藏画布概览（小地图）' },
      { keys: [['.']], desc: '显示 / 隐藏网格点' },
      { keys: [['B']], desc: '显示 / 隐藏连接线' },
      { keys: [['Shift', 'B']], desc: '只看所选节点的关联线' },
    ],
  },
  {
    title: '文字和输入',
    note: '光标在输入框里时，上面的画布快捷键不生效（Ctrl+S 除外），按键都交给输入框。',
    rows: [
      { keys: [['双击文本节点']], desc: '进入编辑；Esc 退出编辑' },
      { keys: [['@']], desc: '在提示词里引用素材：↑ ↓ 选择，Enter 或 Tab 确认，Esc 关掉候选' },
      { keys: [['Backspace'], ['Delete']], desc: '删除光标旁边的素材引用' },
      { keys: [['Enter'], ['F2']], desc: '选中节点后、焦点在标题上时：改名（也可以直接点标题）；改名时 Enter 确认、Esc 取消' },
      { keys: [['方向键'], ['Shift', '方向键']], desc: '焦点在文本节点右下角的大小手柄上时：调整大小（每次 20 / 100）' },
      { keys: [['Enter']], desc: 'AI 助手输入框：发送；Shift+Enter 换行' },
    ],
  },
  {
    title: '菜单和弹窗',
    rows: [
      { keys: [['↑'], ['↓']], desc: '添加节点菜单 / 更多菜单：上下选择' },
      { keys: [['→'], ['←']], desc: '添加节点菜单：打开 / 收起子菜单' },
      { keys: [['Enter']], desc: '添加节点菜单：确认' },
      { keys: [['Esc']], desc: '关闭当前菜单或弹窗' },
      { keys: [['0']], desc: '全屏看图：复位缩放（滚轮缩放、拖动平移、Esc 关闭）' },
      { keys: [['↑'], ['↓']], desc: '左侧节点栏：搜索框里按 ↓ 进到结果，结果里上下移动，第一行再按 ↑ 回到搜索框' },
      { keys: [['方向键'], ['Shift', '方向键']], desc: '裁切弹窗：焦点在裁切框上时移动 / 调整大小（每次 1%）' },
    ],
  },
  {
    title: '标注编辑器（打开标注时）',
    rows: [
      { keys: [['B'], ['R'], ['G'], ['T'], ['E']], desc: '画笔 / 矩形 / 填充 / 文字 / 橡皮' },
      { keys: [['['], [']']], desc: '笔刷变小 / 变大（按住 Shift 每次 10）' },
      { keys: [['Ctrl', 'Z']], desc: '撤销；Ctrl+Shift+Z 或 Ctrl+Y 重做' },
      { keys: [['Ctrl', 'S']], desc: '保存（覆盖原图）' },
      { keys: [['Esc']], desc: '关闭（有改动会先问）' },
    ],
  },
]

/** 按 ? 打开：Shift+/ 在大多数键盘上就是 ?；光标在输入框里不触发 */
export function isShortcutHelpKey(event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>) {
  if (event.ctrlKey || event.metaKey || event.altKey) return false
  return event.key === '?' || (event.shiftKey && event.key === '/')
}

export function CanvasShortcutHelp({ onClose }: { onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    closeRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      /* 打磨16：Tab 留在弹窗里（关闭按钮 ↔ 快捷键列表），以前按 Tab 会跳到弹窗后面的画布按钮上 */
      if (event.key === 'Tab') {
        const dialog = document.querySelector<HTMLElement>('.sf-shortcut-dialog')
        const items = dialog ? [...dialog.querySelectorAll<HTMLElement>('button, [tabindex="0"]')] : []
        if (items.length) {
          event.preventDefault()
          const index = items.indexOf(document.activeElement as HTMLElement)
          const next = event.shiftKey
            ? (index <= 0 ? items.length - 1 : index - 1)
            : (index < 0 || index >= items.length - 1 ? 0 : index + 1)
          items[next].focus()
        }
        return
      }
      if (event.key === 'Escape' || isShortcutHelpKey(event)) {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      if (previous && document.contains(previous)) previous.focus()
    }
  }, [onClose])

  return (
    <div
      className="sf-shortcut-mask"
      data-ro-ok
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="sf-shortcut-dialog" role="dialog" aria-modal="true" aria-labelledby="sf-shortcut-title">
        <header>
          <h3 id="sf-shortcut-title">画布快捷键</h3>
          <span>Mac 上 Ctrl 换成 ⌘</span>
          <button ref={closeRef} type="button" className="sf-shortcut-close" aria-label="关闭快捷键帮助" title="关闭（Esc）" onClick={onClose}>
            ✕
          </button>
        </header>
        <div className="sf-shortcut-body" tabIndex={0} aria-label="快捷键列表（可以用方向键上下滚动）">
          {CANVAS_SHORTCUT_GROUPS.map((group) => (
            <section key={group.title} className="sf-shortcut-group">
              <h4>{group.title}</h4>
              {group.note ? <p className="sf-shortcut-note">{group.note}</p> : null}
              <dl>
                {group.rows.map((row) => (
                  <div key={`${group.title}-${row.desc}`} className="sf-shortcut-row">
                    <dt>
                      {row.keys.map((combo, index) => (
                        <span key={combo.join('+')} className="sf-shortcut-combo">
                          {index > 0 ? <i>或</i> : null}
                          {combo.map((key, keyIndex) => (
                            <span key={key}>
                              {keyIndex > 0 ? <em>+</em> : null}
                              <kbd>{key}</kbd>
                            </span>
                          ))}
                        </span>
                      ))}
                    </dt>
                    <dd>{row.desc}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </div>
  )
}
