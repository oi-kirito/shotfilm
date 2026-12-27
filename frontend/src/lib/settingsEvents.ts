/* 打开设置弹窗的事件（原来在 components/SettingsModal.tsx 里）。
   挪出来是为了 Vite 热更新：组件文件只导出组件，改 SettingsModal 时才能局部刷新，不用整页刷新（打磨 5）。 */

export type SettingsSection =
  | 'account'
  | 'general'
  | 'canvas'
  | 'defaults'
  | 'files'
  | 'models'
  | 'comfy'
  | 'prompts'
  | 'agent'
  | 'diagnose'
  | 'shortcuts'

export const OPEN_SETTINGS_EVENT = 'shuo:open-settings'
export const REFRESH_MODELS_EVENT = 'shuo:refresh-models'
/** 设置里清空了画布标签页：顶栏收到后重读 */
export const CANVAS_TABS_RESET_EVENT = 'shuo:canvas-tabs-reset'

export function openSettings(section?: SettingsSection) {
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: { section } }))
}
