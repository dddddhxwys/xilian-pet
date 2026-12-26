# 昔涟桌宠（xilian-pet）

贴在 Windows 桌面上的**昔涟（Cyrene）**桌面宠物与 DSH 伴生主题：
跟随 DSH（以及 Codex / Antigravity）的会话状态冒泡提示、支持分区互动与桌面端授权审批，并附带「忆晶珍珠 / δ-me13」亮暗双模 DSH 伴生主题。

- **下载与安装指南**：[GitHub Releases](https://github.com/dddddhxwys/xilian-pet/releases) · [在线介绍页](https://dddddhxwys.github.io/xilian-pet/)
- **版权与素材说明**：[NOTICE.md](NOTICE.md) · 代码与文档依 [`LICENSE`](LICENSE)（MITNC-1.0 / MIT + NO CLAUDE）发布

---

## 1. 整体架构

```
┌──────────────────┐   SSE: /xilian-pet/events    ┌─────────────────────┐
│  DSH 本体         │ ──────────────────────────▶ │  pet-shell（外壳）    │
│  Host 插件        │ ◀────────────────────────── │  Electron 透明置顶窗   │
│  /xilian-pet/*    │  POST /approval             │  Live2D + 命中掩码     │
└──────────────────┘                              └─────────────────────┘
        │
        └── 伴生主题包 packages/pet-theme（/xilian-theme/*，独立插件）
```

| 模块 | 目录 | 说明 |
|---|---|---|
| **Host 插件** | `packages/pet-plugin/` | 零依赖、零构建；注册 `/xilian-pet/*` 路由，聚合会话状态并通过 SSE 推送，支持接管桌面审批与命令风险分级 |
| **桌宠外壳** | `packages/pet-shell/` | Electron 透明置顶窗、DSH 自动发现（含换端口自愈）、光标命中测试、开机自启、多 Agent Pet Hub 与面板/设置/审批小窗 |
| **渲染端** | `packages/pet-shell/renderer/` | Live2D 渲染（`live2d.js`）、交互与气泡（`pet.js`）、峰谷时段胶囊、设置与审批界面 |
| **伴生主题** | `packages/pet-theme/` | 独立的 DSH 主题插件：亮色「忆晶珍珠」+ 暗色「δ-me13」配色、开屏与翻书/矩阵转场动画 |
| **工具链** | `tools/` | 离线自测、版本同步、多形态打包、GitHub Release 发布与一键安装脚本 |

## 2. 目录一览

| 路径 | 内容 |
|---|---|
| `packages/pet-plugin/` | Host 插件源码与默认 `cordis.patch.yml` |
| `packages/pet-shell/` | Electron 主进程、多 Agent 适配器（`adapters/`）与渲染端（`renderer/`） |
| `packages/pet-theme/` | DSH 伴生主题源码、分层素材与构建后的 `client.js` |
| `assets/live2d/Cyrene/` | Live2D 模型文件（作者 @是依七哒 授权入库） |
| `tools/` | `check-plugin.mjs`、`build-theme-client.mjs`、`bump-version.mjs`、`package-release.mjs`、`publish-release.mjs`、`setup.mjs`、`setup-theme.mjs` |
| `docs/` | GitHub Pages 落地页（`docs/index.html`）与开发文档 |
| `*.cmd` | 发行包入口：`安装.cmd`、`安装主题.cmd`、`start-pet.cmd`、`检查更新.cmd` |

## 3. 本地开发与验证

```powershell
# 运行全量离线自测（不需要启动 DSH）
node tools/check-plugin.mjs

# 修改 packages/pet-theme 后重新构建客户端 bundle
node tools/build-theme-client.mjs

# 启动桌宠（Ctrl+Shift+Q 退出）
.\start-pet.cmd

# 查看活体插件健康状态（DSH 端口动态变化）
Invoke-RestMethod "$env:DSH_WEB_URL/xilian-pet/health"
Invoke-RestMethod "$env:DSH_WEB_URL/xilian-theme/health"
```

改动生效方式：
- `packages/pet-plugin/*.js`：重启 DSH（看 `/xilian-pet/health` 的 `code`）
- `packages/pet-shell/**`：重启桌宠（`Ctrl+Shift+Q` 后重开 `start-pet.cmd`）
- `packages/pet-theme/*.js`：先跑 `node tools/build-theme-client.mjs`，再刷新 DSH 页面或重启 DSH

## 4. 打包与发布

```powershell
# 1. 同步 4 处 package.json 版本号
node tools/bump-version.mjs 0.4.0

# 2. 按需打出三种发行包（同步更新 versions.json 与 .sha256）
node tools/package-release.mjs --with-model                 # 桌宠 + 主题精简版
node tools/package-release.mjs --with-model --with-electron # 桌宠 + 主题完整版（内置 Electron）
node tools/package-release.mjs --theme-only                 # 仅伴生主题独立版

# 3. 预检并发布到 GitHub Releases（幂等，可重跑）
node tools/publish-release.mjs --dry-run
node tools/publish-release.mjs
```

用户向更新说明统一维护在 `dist-release/RELEASE-NOTES.md`，发布时自动同步为 GitHub Release 正文。

## 5. 文档索引

- 开发者与 AI 协作约定：[AGENTS.md](AGENTS.md)
- 当前状态与历史记录：[docs/接手状态报告-2026-10-11.md](docs/接手状态报告-2026-10-11.md)
- 开发日志与测试指引：[docs/开发日志.md](docs/开发日志.md) · [docs/测试指引.md](docs/测试指引.md)

## 6. 许可证与声明

本项目原创代码与文档依 **MIT + NO CLAUDE（MITNC-1.0）** 许可发布，见 [`LICENSE`](LICENSE)。
Live2D 模型（B站 @是依七哒 授权）、角色形象与相关衍生素材不适用 MITNC-1.0 许可，仅限个人非商业使用，详见 [NOTICE.md](NOTICE.md)。
