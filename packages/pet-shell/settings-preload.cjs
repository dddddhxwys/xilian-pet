// 设置小窗的桥。只暴露必要的四件事，不开放 node 能力。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('xilianSettings', {
  /** 读取当前状态：{ appVersion, settings } */
  get: () => ipcRenderer.invoke('settings:get'),
  /** 局部更新（阶段 4 的滑杆/开关用；现在只有恢复默认会用到） */
  patch: (partial) => ipcRenderer.invoke('settings:patch', partial),
  /** 全部恢复默认 */
  reset: () => ipcRenderer.invoke('settings:reset'),
  /** 把昔涟移回当前屏幕工作区中央 */
  centerPet: () => ipcRenderer.send('settings:center-pet'),
  /** 手动检查更新 */
  checkUpdate: () => ipcRenderer.invoke('settings:check-update'),
  /** 下载并应用增量更新（随后自动重启桌宠） */
  applyUpdate: () => ipcRenderer.invoke('settings:apply-update'),
  /** 在系统浏览器中打开 GitHub 发布页 */
  openRelease: () => ipcRenderer.send('settings:open-release'),
  /** 清除上次更新结果横幅 */
  dismissUpdateResult: () => ipcRenderer.send('settings:dismiss-update-result'),
  /** 订阅主进程推送的更新状态（含下载进度） */
  onUpdateState: (callback) => ipcRenderer.on('settings:update-state', (_event, uState) => callback(uState)),
  /** 关闭设置窗（✕ / 完成 / Esc） */
  close: () => ipcRenderer.send('settings:close'),
})
