// 侧边工作 Agent 图标气泡小窗的预加载桥：只暴露只读状态订阅与尺寸回报，不开放 node 能力。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('xilianAgentBubble', {
  /** 接收主进程推送的 { view, side, opacity } */
  onData: (cb) => ipcRenderer.on('agent-bubble:data', (_event, data) => cb(data)),
  /** 渲染端就绪，请主进程补发最新数据 */
  ready: () => ipcRenderer.send('agent-bubble:ready'),
  /** 回报气泡真实渲染宽高（不含阴影留白），供主进程同步小窗尺寸 */
  resize: (size) =>
    ipcRenderer.send('agent-bubble:resize', {
      width: Number(size?.width),
      height: Number(size?.height),
    }),
})
