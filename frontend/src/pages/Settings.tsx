/* /settings 路由：设置已改成全站弹窗（components/SettingsModal.tsx）。
   直接访问这个地址时由 App 里的 SettingsModalHost 打开弹窗，关闭后回到项目列表；
   这里只渲染一块空白底页，避免弹窗背后出现半个旧页面。旧版整页设置备份在 Settings.tsx.bak。 */
export default function Settings() {
  return <div className="sh-set-route" aria-hidden="true" />
}
