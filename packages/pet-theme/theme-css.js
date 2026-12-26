/**
 * 昔涟 DSH 伴生主题 · 双模样式表生成器（纯函数，无 IO）
 *
 * - 亮色（:root）自动应用「忆晶珍珠」token 与书页样式
 * - 暗色（body[data-ds-dark-theme]）自动切换「δ-me13 渊蓝观测站」token、深蓝书页与微动效小方块
 * - 所有附加 DOM 样式均以 `.xl-theme-*` 命名空间隔离，禁用/卸载时整体移除、零残留
 */
import { DARK_TOKENS, LIGHT_TOKENS } from './tokens.js'

function formatTokenBlock(tokens) {
  return Object.entries(tokens)
    .map(([k, v]) => `  ${k}: ${v};`)
    .join('\n')
}

export function buildThemeCss() {
  const lightVars = formatTokenBlock(LIGHT_TOKENS)
  const darkVars = formatTokenBlock(DARK_TOKENS)

  return `/* xilian-pet-theme dual-mode stylesheet (Light: Opal Pearl / Dark: δ-me13 Observatory) */
:root,
html body {
${lightVars}
}

html body[data-ds-dark-theme] {
${darkVars}
}

/* ── 亮色「忆晶珍珠」主交互按钮珠光渐变（对齐亮色定稿预览，不影响暗色与折叠标题栏）── */
body:not([data-ds-dark-theme]) button[class*="newSession"] {
  background: var(--xl-brand-grad);
  color: #ffffff;
  border-color: transparent;
  box-shadow: 0 2px 10px rgba(229, 130, 162, 0.28);
}
body:not([data-ds-dark-theme]) button[class*="newSession"]:hover {
  background: var(--xl-brand-grad);
  filter: brightness(0.96);
  box-shadow: 0 3px 14px rgba(229, 130, 162, 0.36);
}
body:not([data-ds-dark-theme]) [class*="collapsed"] button[class*="newSession"],
body:not([data-ds-dark-theme]) [class*="collapsed"] button[class*="newSession"]:hover {
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  border-color: transparent;
  box-shadow: none;
  filter: none;
}
body:not([data-ds-dark-theme]) [class*="collapsed"] button[class*="newSession"]:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
body:not([data-ds-dark-theme]) [data-composer-seat] button[class*="primary"] {
  background: var(--xl-brand-grad);
  color: #ffffff;
  box-shadow: 0 2px 8px rgba(229, 130, 162, 0.28);
}
body:not([data-ds-dark-theme]) [data-composer-seat] button[class*="primary"]:hover:not(:disabled) {
  background: var(--xl-brand-grad);
  filter: brightness(0.95);
  box-shadow: 0 3px 12px rgba(229, 130, 162, 0.36);
}

/* ── 欢迎页 hero 布局变量（亮/暗共用同一套黄金比例）── */
:root {
  --xl-book-h: clamp(230px, min(44vh, calc(100vh - 362px)), 400px);
  --xl-book-host-top: clamp(24px, 4.2vh, 48px);
  --xl-book-title-gap: 22px;
  --xl-composer-bottom: 24px;
}
@media (max-height: 620px) {
  :root {
    --xl-book-h: clamp(170px, min(40vh, calc(100vh - 330px)), 230px);
    --xl-book-host-top: clamp(14px, 2.8vh, 28px);
  }
}

/* ── Ambient Corner Decoration Layer (Light: Cyrene Ripples / Dark: δ-me13 Blueprint + Micro-Blocks) ── */
.xl-theme-deco-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  /* 高于应用外框（AppFrame 的栏位用 70/71）、低于弹层菜单（100/1000/1100）：
     z-index 取 80，既能压在栏位底色上显示线稿，又不会盖住菜单/对话框。 */
  z-index: 80;
  overflow: hidden;
}
.xl-theme-deco-svg {
  position: absolute;
  top: 0;
  right: 0;
  width: 384px;
  height: 384px;
  pointer-events: none;
}
.xl-theme-deco-dark { display: none; }
body[data-ds-dark-theme] .xl-theme-deco-light { display: none; }
body[data-ds-dark-theme] .xl-theme-deco-dark { display: block; }

/* ── Subtle Peripheral Micro-Blocks (Dark Mode Only) ── */
@keyframes xlMbPulse {
  0%, 100% { opacity: 0.14; }
  45% { opacity: 0.56; }
  55% { opacity: 0.42; }
}
@keyframes xlMbShiftX {
  0%, 72%, 100% { transform: translateX(0); opacity: 0.18; }
  78% { transform: translateX(6px); opacity: 0.58; }
  88% { transform: translateX(6px); opacity: 0.46; }
  94% { transform: translateX(0); opacity: 0.24; }
}
@keyframes xlMbFlicker {
  0%, 82%, 100% { opacity: 0.12; }
  84% { opacity: 0.62; }
  86% { opacity: 0.16; }
  89% { opacity: 0.58; }
  95% { opacity: 0.14; }
}
@keyframes xlMbStepSeq {
  0%, 100% { opacity: 0.16; }
  20% { opacity: 0.72; }
  42% { opacity: 0.16; }
}
@keyframes xlMbFloatY {
  0%   { transform: translateY(6px); opacity: 0; }
  22%  { opacity: 0.44; }
  78%  { opacity: 0.36; }
  100% { transform: translateY(-10px); opacity: 0; }
}
.xl-mb-pulse   { animation: xlMbPulse 5.2s ease-in-out infinite; }
.xl-mb-shift   { animation: xlMbShiftX 7.4s ease-in-out infinite; }
.xl-mb-flicker { animation: xlMbFlicker 6.8s linear infinite; }
.xl-mb-seq     { animation: xlMbStepSeq 3.6s ease-in-out infinite; }

/* ── 欢迎页氛围层：亮色忆晶珍珠三色光晕 / 暗色 δ-me13 深空氛围 + 点阵 + 边缘微方块 ── */
.xl-hero-ambient {
  position: absolute;
  inset: 0;
  z-index: 0;
  overflow: hidden;
  pointer-events: none;
}
.xl-ambient-aura {
  position: absolute;
  inset: 0;
  background:
    radial-gradient(46% 38% at 88% 8%, rgba(240, 162, 190, 0.22), transparent 70%),
    radial-gradient(36% 34% at 64% 22%, rgba(142, 200, 246, 0.20), transparent 72%),
    radial-gradient(40% 32% at 24% 92%, rgba(169, 139, 216, 0.16), transparent 74%),
    linear-gradient(135deg, rgba(243, 238, 248, 0.50) 0%, rgba(252, 251, 254, 0) 46%, rgba(238, 244, 251, 0.50) 100%);
}
body[data-ds-dark-theme] .xl-ambient-aura {
  background:
    radial-gradient(46% 38% at 86% 6%, rgba(74, 132, 218, 0.14), transparent 72%),
    radial-gradient(40% 34% at 22% 96%, rgba(88, 112, 196, 0.10), transparent 74%),
    radial-gradient(55% 45% at 50% 38%, rgba(21, 28, 44, 0.30), transparent 78%),
    linear-gradient(160deg, rgba(15, 22, 38, 0.35) 0%, rgba(10, 14, 24, 0) 58%);
}
.xl-ambient-grid {
  position: absolute;
  inset: 0;
  opacity: 0;
  background-image: radial-gradient(rgba(130, 174, 236, 0.14) 1px, transparent 1px);
  background-size: 26px 26px;
  -webkit-mask-image: radial-gradient(ellipse at 50% 48%, rgba(0, 0, 0, 0.55) 0%, rgba(0, 0, 0, 0.16) 55%, rgba(0, 0, 0, 0) 82%);
  mask-image: radial-gradient(ellipse at 50% 48%, rgba(0, 0, 0, 0.55) 0%, rgba(0, 0, 0, 0.16) 55%, rgba(0, 0, 0, 0) 82%);
}
body[data-ds-dark-theme] .xl-ambient-grid { opacity: 1; }
.xl-ambient-micro { position: absolute; inset: 0; display: none; }
body[data-ds-dark-theme] .xl-ambient-micro { display: block; }
.xl-mb-edge { position: absolute; display: block; pointer-events: none; }
.xl-mb-edge-1 { left: 20px; top: 34%; width: 8px; height: 8px; background: rgba(64, 128, 242, 0.55); animation: xlMbFloatY 8.2s ease-in-out infinite; animation-delay: 0.4s; }
.xl-mb-edge-2 { left: 28px; top: 46%; width: 16px; height: 3px; background: rgba(140, 192, 250, 0.50); animation: xlMbShiftX 7.4s ease-in-out infinite; animation-delay: 2.1s; }
.xl-mb-edge-3 { left: 16px; bottom: 24%; width: 6px; height: 6px; border: 1px solid rgba(140, 192, 250, 0.65); animation: xlMbPulse 5.2s ease-in-out infinite; animation-delay: 1.5s; }
.xl-mb-edge-4 { right: 24px; top: 44%; width: 10px; height: 6px; background: rgba(99, 158, 232, 0.52); animation: xlMbFloatY 8.2s ease-in-out infinite; animation-delay: 3.4s; }
.xl-mb-edge-5 { right: 32px; bottom: 28%; width: 6px; height: 6px; background: rgba(126, 194, 255, 0.65); animation: xlMbFlicker 6.8s linear infinite; animation-delay: 0.8s; }
.xl-mb-edge-6 { right: 20px; bottom: 36%; width: 14px; height: 3px; background: rgba(64, 128, 242, 0.55); animation: xlMbShiftX 7.4s ease-in-out infinite; animation-delay: 4.2s; }

/* 暗色观测站等宽角标（亮色隐藏；极低干扰，不挡点击） */
.xl-ambient-telemetry {
  position: absolute;
  display: none;
  pointer-events: none;
  white-space: nowrap;
  font-family: "JetBrains Mono", "Cascadia Code", Consolas, "Courier New", monospace;
  font-size: 10px;
  line-height: 1;
  letter-spacing: 0.14em;
  color: rgba(140, 192, 250, 0.42);
}
body[data-ds-dark-theme] .xl-ambient-telemetry { display: block; }
.xl-ambient-telemetry-tl { left: 26px; top: 22px; }
.xl-ambient-telemetry-br { right: 30px; bottom: clamp(164px, 21vh, 188px); }

/* ── conversation.hero.frame 插槽层（布局中性，不改变会话滚动体）── */
/* DSH 仅对 [data-phase="hero"] 设了 isolation: isolate；补齐会话态 [data-conversation-region="chat"]
   的堆叠隔离，让 z-index:-1 的 .xl-ambient-aura 在对话页也能浮在底色之上、消息之下。 */
[data-conversation-region="chat"] { isolation: isolate; }
.xl-hero-frame { display: contents; }
.xl-book-host {
  /* 绝对定位锚在 Conversation 根的定位上下文里；z-index:-1 由宿主的堆叠隔离
     保证「在会话背景之上、在所有会话内容之下」，因此永远不会挡住点击。 */
  position: absolute;
  inset: 0;
  z-index: -1;
  display: flex;
  /* 首页的标题 + 输入卡在 HeroShell 里是垂直居中的（height:100% + center），
     所以书页贴顶部放，正好落在标题上方那块留白里，不会压住任何文字。 */
  align-items: flex-start;
  justify-content: center;
  padding-top: var(--xl-book-host-top, 34px);
  pointer-events: none;
  overflow: hidden;
}
/* 会话态（data-xl-visible="0"）只隐藏书页本体及欢迎页专属点阵/微方块/角标，
   保留 .xl-ambient-aura 光晕常驻对话页背景（与亮色/暗色预览一致）。 */
.xl-book-host[data-xl-visible="0"] .xl-ambient-grid,
.xl-book-host[data-xl-visible="0"] .xl-ambient-micro,
.xl-book-host[data-xl-visible="0"] .xl-ambient-telemetry { display: none; }

/* ── Animated HD 《如我所书》 3D Welcome Stage ── */
.xl-book-stage {
  --xl-book-shift: -3.5%;
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  perspective: 1100px;
  padding: 10px 28px 2px;
  user-select: none;
  transform: translateY(var(--xl-book-shift));
  opacity: 1;
  transition: opacity 420ms ease;
  pointer-events: none;
}
.xl-book-host[data-xl-visible="0"] .xl-book-stage { visibility: hidden; opacity: 0; }
.xl-book-rig {
  position: relative;
  transform-style: preserve-3d;
  will-change: transform;
}
.xl-book-card {
  position: relative;
  display: inline-block;
  line-height: 0;
  transform-style: preserve-3d;
  will-change: transform, filter;
}
.xl-book-card.xl-is-opening {
  /* 均衡顺滑起势 + 柔缓收尾（P1.y 取 0.36：既不慢到像停顿，也不急到掉帧瞬移）；
     翻书 3D 旋转期间彻底关闭 drop-shadow 滤镜，避免每帧两道离屏高斯模糊。 */
  transition: transform 820ms cubic-bezier(0.22, 0.36, 0.20, 1);
  transform: translateX(46%) scale(1.04) rotateX(4deg) rotateY(-4deg) !important;
  filter: none !important;
}

/* Symmetric Double-Sided Open Pages (Light: Warm Parchment / Dark: Abyssal Sapphire) */
.xl-book-back-pages {
  position: absolute;
  inset: 3.2% 5.2% 3.2% 3.8%;
  border-radius: 3px 10px 10px 3px;
  background: linear-gradient(90deg, #ede5dc 0%, #fbf7f2 10%, #fffdf9 82%, #f4ece3 100%);
  box-shadow:
    inset 12px 0 18px -10px rgba(98, 78, 128, 0.28),
    inset -2px 0 0 rgba(212, 186, 138, 0.45),
    4px 2px 0 #f6efe7,
    7px 4px 0 #ebe2d8,
    0 14px 30px rgba(72, 58, 110, 0.18);
  opacity: 0;
  pointer-events: none;
  transform: translateZ(-2px);
  transition: opacity 220ms ease;
  overflow: hidden;
}
body[data-ds-dark-theme] .xl-book-back-pages {
  background: linear-gradient(90deg, #151b2b 0%, #1c2438 12%, #212b42 82%, #161d2e 100%);
  box-shadow:
    inset 12px 0 20px -10px rgba(4, 7, 16, 0.72),
    inset -2px 0 0 rgba(124, 178, 242, 0.32),
    4px 2px 0 #192134,
    7px 4px 0 #111726,
    0 14px 34px rgba(0, 0, 0, 0.56);
}
.xl-book-card.xl-is-opening .xl-book-back-pages { opacity: 1; }

/* 翻开后露出的对开内页：香槟金细框 + 页徽 + 装饰行 + 书脊辉光 */
.xl-page-inner-frame {
  position: absolute;
  inset: 14px 14px 14px 20px;
  border: 1px solid rgba(194, 154, 69, 0.34);
  border-radius: 2px 6px 6px 2px;
}
.xl-page-emblem {
  position: absolute;
  top: 26%;
  left: 52%;
  transform: translate(-50%, -50%);
  font-size: 20px;
  line-height: 1;
  color: rgba(229, 130, 162, 0.42);
  text-shadow: 0 0 12px rgba(229, 130, 162, 0.28);
}
.xl-page-lines {
  position: absolute;
  left: 22%;
  right: 16%;
  top: 44%;
  display: flex;
  flex-direction: column;
  gap: 11px;
}
.xl-page-lines span {
  display: block;
  height: 1.5px;
  border-radius: 99px;
  background: linear-gradient(90deg, rgba(164, 136, 210, 0.12), rgba(194, 154, 69, 0.24), rgba(229, 130, 162, 0.14));
}
.xl-page-lines span:last-child { width: 64%; }
.xl-page-spine-glow {
  position: absolute;
  inset: 0;
  background: radial-gradient(ellipse at 12% 50%, rgba(255, 224, 238, 0.55) 0%, rgba(255, 240, 220, 0.22) 38%, rgba(255, 255, 255, 0) 74%);
  opacity: 0;
  transition: opacity 420ms ease 140ms;
}
.xl-book-card.xl-is-opening .xl-page-spine-glow { opacity: 1; }
body[data-ds-dark-theme] .xl-page-inner-frame { border-color: rgba(124, 178, 242, 0.24); }
body[data-ds-dark-theme] .xl-page-emblem {
  font-size: 18px;
  color: rgba(140, 192, 250, 0.50);
  text-shadow: 0 0 12px rgba(99, 158, 232, 0.34);
}
body[data-ds-dark-theme] .xl-page-lines span {
  background: linear-gradient(90deg, rgba(54, 108, 216, 0.16), rgba(140, 192, 250, 0.26), rgba(64, 128, 242, 0.14));
}
body[data-ds-dark-theme] .xl-page-spine-glow {
  background: radial-gradient(ellipse at 12% 50%, rgba(99, 158, 232, 0.30) 0%, rgba(56, 108, 200, 0.12) 42%, rgba(6, 10, 18, 0) 76%);
}

.xl-book-cover-hinge {
  position: relative;
  transform-origin: 4% 50%;
  transform-style: preserve-3d;
  transform: rotateY(0deg);
  transition: transform 1100ms cubic-bezier(0.24, 0.32, 0.18, 1);
  will-change: transform;
}
.xl-book-card.xl-is-opening .xl-book-cover-hinge { transform: rotateY(-158deg); }

.xl-book-front-face {
  position: relative;
  backface-visibility: hidden;
  -webkit-backface-visibility: hidden;
}
.xl-book-inner-face {
  position: absolute;
  inset: 3.2% 5.2% 3.2% 3.8%;
  border-radius: 10px 3px 3px 10px;
  background: linear-gradient(270deg, #ede5dc 0%, #fbf7f2 10%, #fffdf9 82%, #f4ece3 100%);
  box-shadow:
    inset -12px 0 18px -10px rgba(98, 78, 128, 0.28),
    inset 2px 0 0 rgba(212, 186, 138, 0.45),
    -4px 2px 0 #f6efe7,
    -7px 4px 0 #ebe2d8,
    0 14px 30px rgba(72, 58, 110, 0.18);
  transform: rotateY(180deg);
  backface-visibility: hidden;
  -webkit-backface-visibility: hidden;
  pointer-events: none;
  overflow: hidden;
}
body[data-ds-dark-theme] .xl-book-inner-face {
  background: linear-gradient(270deg, #151b2b 0%, #1c2438 12%, #212b42 82%, #161d2e 100%);
  box-shadow:
    inset -12px 0 20px -10px rgba(4, 7, 16, 0.72),
    inset 2px 0 0 rgba(124, 178, 242, 0.32),
    -4px 2px 0 #192134,
    -7px 4px 0 #111726,
    0 14px 34px rgba(0, 0, 0, 0.56);
}

/* 封二内页细节（香槟金细框 + 书脊辉光） */
.xl-inner-cover-frame {
  position: absolute;
  inset: 14px 20px 14px 14px;
  border: 1px solid rgba(194, 154, 69, 0.34);
  border-radius: 6px 2px 2px 6px;
}
.xl-inner-spine-glow {
  position: absolute;
  inset: 0;
  background: radial-gradient(ellipse at 88% 50%, rgba(255, 224, 238, 0.50) 0%, rgba(255, 240, 220, 0.20) 38%, rgba(255, 255, 255, 0) 74%);
}
body[data-ds-dark-theme] .xl-inner-cover-frame { border-color: rgba(124, 178, 242, 0.24); }
body[data-ds-dark-theme] .xl-inner-spine-glow {
  background: radial-gradient(ellipse at 88% 50%, rgba(99, 158, 232, 0.28) 0%, rgba(56, 108, 200, 0.10) 42%, rgba(6, 10, 18, 0) 76%);
}

.xl-book-img {
  display: block;
  /* 欢迎页视觉主角：常规 740–900px 视口约 320–380px，矮窗口按视口收缩。 */
  height: var(--xl-book-h, clamp(230px, 44vh, 400px));
  width: auto;
  user-select: none;
  -webkit-user-drag: none;
}

/* 欢迎页 hero 布局（仅 [data-phase="hero"]，不影响会话态 / 弹层）：
   1) 输入卡沉底（flex 布局，绝不用 transform，避免成为 fixed 弹层包含块）；
   2) 标题从 composer 原居中堆叠中抽离，绝对定位到书本地面投影正下方；
   3) 书页放大居中落于主区中上部，标题与底部输入卡之间保持大片留白。 */
div[data-phase="hero"] [data-conversation-content] [data-conversation-scroll] {
  justify-content: flex-start;
}
div[data-phase="hero"] [data-conversation-content] [data-conversation-scroll] > [data-composer-seat] {
  position: relative;
  top: auto;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  padding-bottom: var(--xl-composer-bottom, 24px);
}
div[data-phase="hero"] [data-composer-seat] [class*="composerHero"] {
  align-self: center;
  padding-bottom: 0;
}
div[data-phase="hero"] [data-composer-seat] [class*="composerHero"] > div:first-child:has([class*="headline"]) {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(var(--xl-book-host-top, 34px) + var(--xl-book-h, 362px) + 25.5px + var(--xl-book-title-gap, 22px));
  height: auto;
  padding: 0 24px;
}
.xl-book-glare {
  position: absolute;
  inset: 0;
  pointer-events: none;
  -webkit-mask-size: 100% 100%;
  mask-size: 100% 100%;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  background: linear-gradient(var(--ga, 135deg),
    rgba(255, 250, 255, 0.16) 0%,
    rgba(255, 255, 255, 0.04) 45%,
    rgba(42, 34, 72, 0.10) 100%);
  mix-blend-mode: soft-light;
  opacity: var(--go, 0.45);
  transition: opacity 280ms ease;
}
body[data-ds-dark-theme] .xl-book-glare {
  background: linear-gradient(var(--ga, 135deg),
    rgba(176, 212, 255, 0.14) 0%,
    rgba(120, 172, 240, 0.03) 45%,
    rgba(6, 10, 20, 0.16) 100%);
  opacity: var(--go, 0.50);
}
.xl-astro-sun {
  position: absolute;
  left: 49.860%;
  top: 49.988%;
  width: 54.676%;
  height: 40.533%;
  transform: translate(-50%, -50%);
  pointer-events: none;
  will-change: transform;
}
.xl-astro-big-cres {
  position: absolute;
  left: 49.860%;
  top: 49.988%;
  width: 44.604%;
  height: 33.067%;
  transform: translate(-50%, -50%);
  pointer-events: none;
  will-change: transform;
}
.xl-astro-small {
  position: absolute;
  width: 21.583%;
  height: 16.000%;
  pointer-events: none;
  will-change: transform;
}
.xl-astro-cres  { left: 32.734%; top: 35.333%; transform: translate(-50%, -50%); }
.xl-astro-star6 { left: 65.108%; top: 58.533%; transform: translate(-50%, -50%); }
.xl-book-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.xl-book-ground-shadow {
  width: 176px;
  height: 16px;
  margin-top: 10px;
  border-radius: 9999px;
  background: radial-gradient(ellipse at center,
    rgba(86, 72, 134, 0.22) 0%,
    rgba(128, 108, 178, 0.09) 48%,
    rgba(128, 108, 178, 0) 76%);
  filter: blur(4px);
  pointer-events: none;
  will-change: transform, opacity;
}
body[data-ds-dark-theme] .xl-book-ground-shadow {
  width: 186px;
  filter: blur(5px);
  background: radial-gradient(ellipse at center,
    rgba(84, 142, 224, 0.24) 0%,
    rgba(46, 86, 168, 0.09) 50%,
    rgba(46, 86, 168, 0) 78%);
}

/* ── Scoped Transition Overlays (Light Sakura Storm / Dark Two-Wave Scanline) ──
   全部 4 层收束在 .xl-transition-scope 内：运行时按主对话卡片 paneRect + borderRadius
   定位并 overflow:hidden 裁切，绝不溢出到左侧侧栏或顶部窗口标题栏。 */
.xl-transition-scope {
  position: fixed;
  left: 0;
  top: 0;
  width: 100vw;
  height: 100vh;
  z-index: 9984;
  overflow: hidden;
  pointer-events: none;
  display: none;
}
.xl-transition-veil {
  /* 0ms 就落下的柔光帷幕：先把「新会话已经渲染出来」那一帧盖住，
     书页再在它上方翻开，最后被樱吹雪 / 蓝光矩阵扫过。 */
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  z-index: 1;
  pointer-events: none;
  opacity: 0;
  background: var(--xl-veil-bg);
  transition: opacity 160ms ease-out;
  will-change: opacity;
}
.xl-transition-book-host {
  /* 转场时书页临时搬到 scoped 容器内：默认铺满容器居中兜底；运行时会把宿主内联
     锚定到欢迎页原位（相对 paneRect 的 left/top/width/height），实现零跳变原地翻开。 */
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
/* 锚定后的宿主已经位于书页原位的视觉矩形；书页自身不再叠加欢迎页的 -3.5% 位移，
   否则会二次偏移。搬回 .xl-book-host 后此规则自动失效。 */
.xl-transition-book-host .xl-book-stage {
  transform: none;
}
.xl-transition-mist {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  z-index: 3;
  pointer-events: none;
  opacity: 0;
  /* 只用 --xl-mist-bg 的柔光径向渐变封幕；禁止背景模糊滤镜（会每帧对下方整页
     做高斯模糊回读，是真机转场掉帧最大元凶）。 */
  background: var(--xl-mist-bg);
  will-change: opacity;
}
.xl-transition-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  z-index: 4;
  pointer-events: none;
}

/* ── 双模开屏动画浮层（亮色 6.4s 羽尖手书 / 暗色 4.1s δ-me13 终端→如我所书，可随时点击/Esc 跳过）── */
/* 启动零闪烁帷幕：同步解析阶段即刻盖住「HARNESS / Loading plugins...」，待首帧就绪或 1.8s 硬超时自动撤除 */
html.xl-splash-booting:not([data-ds-theme-source="dark"]):not(:has(body[data-ds-dark-theme]))::before {
  content: "";
  position: fixed;
  inset: 0;
  z-index: 9989;
  pointer-events: none;
  background:
    radial-gradient(46% 38% at 88% 8%, rgba(240, 162, 190, 0.22), transparent 70%),
    radial-gradient(36% 34% at 64% 22%, rgba(142, 200, 246, 0.20), transparent 72%),
    radial-gradient(40% 32% at 24% 92%, rgba(169, 139, 216, 0.16), transparent 74%),
    #fcfbfe;
}
html.xl-splash-booting[data-ds-theme-source="dark"]::before,
html.xl-splash-booting:has(body[data-ds-dark-theme])::before {
  content: "";
  position: fixed;
  inset: 0;
  z-index: 9989;
  pointer-events: none;
  background:
    radial-gradient(38% 55% at 79% 17%, rgba(29,67,102,.31), transparent),
    radial-gradient(69% 76% at 53% 48%, rgba(24,54,85,.65), transparent),
    #070e1c;
}
.xl-splash-overlay {
  position: fixed;
  inset: 0;
  z-index: 9990;
  display: flex;
  align-items: center;
  justify-content: center;
  background:
    radial-gradient(46% 38% at 88% 8%, rgba(240, 162, 190, 0.22), transparent 70%),
    radial-gradient(36% 34% at 64% 22%, rgba(142, 200, 246, 0.20), transparent 72%),
    radial-gradient(40% 32% at 24% 92%, rgba(169, 139, 216, 0.16), transparent 74%),
    #fcfbfe;
  opacity: 1;
  transition: opacity 420ms cubic-bezier(0.22, 0.61, 0.36, 1);
  cursor: pointer;
  user-select: none;
  overflow: hidden;
}
.xl-splash-overlay.xl-splash-dark {
  background:
    radial-gradient(38% 55% at 79% 17%, rgba(29,67,102,.31), transparent),
    radial-gradient(69% 76% at 53% 48%, rgba(24,54,85,.65), transparent),
    #070e1c;
}
.xl-splash-overlay.xl-splash-leaving {
  opacity: 0;
  pointer-events: none;
}
.xl-splash-canvas {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: fill;
  pointer-events: none;
}
.xl-splash-skip {
  position: fixed;
  right: 26px;
  bottom: 20px;
  z-index: 1;
  padding: 4px 2px;
  border: none;
  background: transparent;
  box-shadow: none;
  color: #6d6280;
  font: 11px/1.2 "Inter", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  letter-spacing: 0.08em;
  opacity: 0.44;
  cursor: pointer;
  transition: opacity 180ms ease, color 160ms ease;
}
.xl-splash-skip:hover {
  opacity: 0.88;
  color: #362c47;
}
.xl-splash-dark .xl-splash-skip {
  background: transparent;
  border: none;
  box-shadow: none;
  color: #a9c3e8;
}
.xl-splash-dark .xl-splash-skip:hover {
  opacity: 0.9;
  color: #e8f3ff;
}

/* 开屏落位后的工作台错峰揭幕（Staggered Reveal）：书本原地稳住无缝接力，侧栏/输入卡轻盈浮现 */
@keyframes xlSplashRevealSlideX {
  0% { opacity: 0; transform: translate3d(-14px, 0, 0); }
  100% { opacity: 1; transform: translate3d(0, 0, 0); }
}
@keyframes xlSplashRevealRiseY {
  0% { opacity: 0; transform: translate3d(0, 14px, 0); }
  100% { opacity: 1; transform: translate3d(0, 0, 0); }
}
html.xl-splash-revealing aside,
html.xl-splash-revealing [class*="sidebar"]:not(button):not(svg) {
  animation: xlSplashRevealSlideX 380ms cubic-bezier(0.22, 1, 0.36, 1) 40ms both;
}
html.xl-splash-revealing [data-composer-seat] {
  animation: xlSplashRevealRiseY 420ms cubic-bezier(0.22, 1, 0.36, 1) 120ms both;
}

/* 开屏全屏遮罩期间冻结底层主题动画与 drop-shadow 滤镜，把 GPU 合成资源 100% 让给开屏 */
html.xl-splash-active .xl-mb-pulse,
html.xl-splash-active .xl-mb-shift,
html.xl-splash-active .xl-mb-flicker,
html.xl-splash-active .xl-mb-seq,
html.xl-splash-active .xl-mb-float,
html.xl-splash-active .xl-mb-edge,
html.xl-splash-active .xl-book-stage {
  animation-play-state: paused !important;
}
html.xl-splash-active .xl-book-card {
  filter: none !important;
}
/* 借 DSH 官方 preload 的 --dsw-specific-sidebar-fill 探针，在开屏期间把 Windows 原生 — □ × 顶栏底色切为全透明 */
html.xl-splash-booting,
html.xl-splash-booting body,
html.xl-splash-active,
html.xl-splash-active body {
  --dsw-specific-sidebar-fill: rgba(0, 0, 0, 0) !important;
}

@media (prefers-reduced-motion: reduce) {
  .xl-mb-pulse, .xl-mb-shift, .xl-mb-flicker, .xl-mb-seq, .xl-mb-float,
  .xl-mb-edge, .xl-book-stage,
  html.xl-splash-revealing aside,
  html.xl-splash-revealing [class*="sidebar"],
  html.xl-splash-revealing [data-composer-seat] {
    animation: none !important;
  }
  .xl-book-card, .xl-book-cover-hinge, .xl-transition-veil { transition: none !important; }
}
`
}
