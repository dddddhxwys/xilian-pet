// 独立菜单小窗的桥。只暴露必要的几件事，不开放 node 能力。
// 派活 / 打断 / 输入框防失焦（menu:prompt / menu:interrupt / menu:dirty / menu:select-session）
// 已按用户要求整体移除，菜单转为只读状态看板 + 就地审批 + 勿扰与设置入口。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('xilianMenu', {
  /** 主进程在弹出前把要显示的数据推过来（会话列表 + 待审批 + 用量 + 连接 + 勿扰状态） */
  onData: (callback) => ipcRenderer.on('menu:data', (_event, data) => callback(data)),
  /**
   * 告诉主进程"渲染端监听已就绪，可以补发数据了"。
   * `loadFile()` 是异步的，首次打开时 show() 那次 send 会丢，靠 ready 补发。
   */
  ready: () => ipcRenderer.send('menu:ready'),

  /** 插件（SSE）连接状态变化时推送 */
  onLink: (callback) => ipcRenderer.on('menu:link', (_event, link) => callback(link)),

  /** 在菜单里就地处理 DSH 审批（允许 / 拒绝） */
  decideApproval: (payload) => ipcRenderer.invoke('menu:decide-approval', payload),

  /** 将对应 Agent 主窗口提到最前（用于 Antigravity / Codex 等外部审批与提问） */
  focusAgent: (source) => ipcRenderer.invoke('menu:focus-agent', String(source)),

  /** 上报卡片实际内容高度，主进程弹性调整菜单窗口高度 */
  resize: (height) => ipcRenderer.send('menu:resize', Number(height)),

  /** 主动收起（Esc） */
  close: () => ipcRenderer.send('menu:close'),

  /** 打开设置窗（面板右上角 ⚙） */
  openSettings: () => ipcRenderer.send('pet:open-settings'),
})
