/* AI 助手统一入口：顶栏只有一个「AI 助手」按钮，按所在页面把开关事件发给对应的面板。
 * - 剧本工作台：WorkspaceAssistant 监听 WORKSPACE_ASSISTANT_EVENT（与 WorkspaceAssistant.ASSISTANT_EVENT 同名）
 * - 画布：ProjectCanvas 监听 CANVAS_AGENT_EVENT 开关 CanvasAgentPanel
 * 面板开关后发 AI_STATE_EVENT，顶栏据此高亮按钮。
 */
export const WORKSPACE_ASSISTANT_EVENT = 'shotfilm:workspace-assistant'
export const CANVAS_AGENT_EVENT = 'shotfilm:canvas-agent'
export const AI_STATE_EVENT = 'shotfilm:ai-assistant-state'

/** 处理了事件的一方把 handled 设为 true，发送方据此判断要不要走兜底 */
export type AiToggleDetail = { toggle?: boolean; handled?: boolean }
export type AiStateDetail = { open: boolean; source: 'workspace' | 'canvas' }

/** 外部（空状态文案、入口按钮）唤起剧本工作台助手：open=true 打开，text 预填，send=true 直接发送。
 *  q1125c：从 WorkspaceAssistant.tsx 挪到这里——组件文件只导出组件，Vite 热更新才不会退成整页刷新 */
export type WorkspaceAssistantEventDetail = { text?: string; send?: boolean } & AiToggleDetail
export function openWorkspaceAssistant(detail: WorkspaceAssistantEventDetail = {}) {
  window.dispatchEvent(new CustomEvent<WorkspaceAssistantEventDetail>(WORKSPACE_ASSISTANT_EVENT, { detail }))
}

export function emitAiState(detail: AiStateDetail) {
  window.dispatchEvent(new CustomEvent<AiStateDetail>(AI_STATE_EVENT, { detail }))
}
