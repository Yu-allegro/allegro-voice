# Allegro Voice · 设计系统规范（DESIGN.md）

> 确立基线：2026-12-22 · 视觉路线：**舞台暗房 × 角色聚光演播台（Refined Glass Studio）**（Operate + Experience 融合模式）

---

## 1. 视觉主题与氛围（Visual Theme & Atmosphere）

- **产品形态**：基于 Tauri + Vue 3 + PixiJS v7 + Live2D Cubism 5 的 Project SEKAI 语音播放器、字幕气泡预览与离线批量透明视频导出工作台。
- **设计模式（Operate + Experience）**：演播台工具面板退后，Live2D 舞台画布居中成为视觉主角；26 位角色代表色（`--character`）通过 `themeFor()` 自动校准文本对比度后，克制点亮播放键、激活项、进度波形与舞台微光。
- **气质关键词**：精准、克制、电影感暗房、通透磨砂控台、绝不干扰视频帧画面与录制性能。

---

## 2. 色彩与语义角色（Color Palette & Roles）

| 语义角色 | 浅色模式（Light） | 深色模式（Dark） | 用途 |
| :--- | :--- | :--- | :--- |
| 底板画布 (`--ground`) | `#ecf1f7` | `#080b12` | 外框底色与低频背景 |
| 抬升主面 (`--paper`) | `#fafcfe` | `#111622` | 主面板、气泡背景混色基色 |
| 玻璃面板 (`--panel`) | `rgba(252, 253, 255, 0.86)` | `rgba(17, 22, 34, 0.84)` | 顶栏、左右控台侧栏 |
| 输入凹槽 (`--field`) | `#f2f5fa` | `#171e2e` | 搜索框、下拉、参数输入框、导航轨 |
| 主文字 (`--ink`) | `#131c2e` | `#f0f4fc` | 标题、台词正文、主控件文案 |
| 次文字 (`--muted`) | `#56657c`（提升对比度） | `#98a7c0`（提升对比度） | 说明标签、未选中项、时间码副标 |
| 发丝描边 (`--line`) | `rgba(15, 23, 42, 0.09)` | `rgba(255, 255, 255, 0.09)` | 区域分割、控件轮廓 |
| 角色强调 (`--character` / `--a`) | 默认 `#29bba8`（随角色切换） | 同源自动提亮（对比度 `>= 0.38`） | 播放主键、波形进度、开关、焦点环 |
| 柔和选中 (`--soft`) | `mix(character 13%, paper)` | `mix(character 16%, paper)` | 当前分组/台词选中底色 |
| 透明棋盘 (`--checker-a/b`) | `#e6ebf1` / `#f8fafc` | `#182030` / `#202a3d` | 透明背景导出预览底纹 |

---

## 3. 排版规则（Typography Rules）

- **界面字体栈**：`'Segoe UI Variable Text', 'Segoe UI Variable', 'Microsoft YaHei UI', 'Yu Gothic UI', system-ui, sans-serif`（基准 `13px`，行高 `1.55`）。
- **气泡台词字体**：内嵌原版 `FOT-RodinNTLGPro-DB`（`/game-ui/fot-rodinntlgpro-db.otf`），用于画布气泡实时还原。
- **字阶规范**：
  - 品牌字标：`.brand` `18px` Bold（`-0.03em`）；
  - 分区标题：`h2` `13.5px` Semibold；
  - 常规控制与台词项：`13px`；
  - 提示/时间码/徽章：`11px–12px`。
- **数字对齐**：播放时间码（`.transport time`）、缩放百分比与批量进度数字一律启用 `font-variant-numeric: tabular-nums`。

---

## 4. 组件样式与状态（Component Stylings）

- **播放与导出主键（`.primary` / `.play`）**：角色代表色填充 + 顶部微高光 + 柔色投影；自动根据亮度计算黑白前景色（`--button-ink`），悬停轻抬、按压 `scale(0.96)`（圆钮 `0.94`）。
- **玻璃次要按钮（`.border`）**：半透明磨砂底 + `1px` 玻璃边 + 内顶高光，悬停提亮边缘。
- **自定义开关（`input[type="checkbox"]`）**：演播台胶囊滑块，勾选态染角色强调色，滑块走 `--ease-lens` 阻尼过渡。
- **波形进度条（`.transport .wave`）**：180 根 RMS 能量柱实时高亮已播部分，拖拽范围滑块平滑定位。
- **对话框（`.dialog` / `.onboarding-dialog`）**：居中磨砂玻璃浮层，使用 `@starting-style` 从 `scale(0.96) + translateY(10px)` 柔和淡入，配合分段导航 `.settings-nav`。

---

## 5. 布局与留白节奏（Layout Principles）

- **三栏演播台壳层**：顶部固定工具栏（`58px`）+ 左侧曲库与台词栏（可折叠）+ 中央自适应 Live2D 舞台（底部嵌入播放控制栏 Transport）+ 右侧画布与导出参数栏（可折叠）。
- **矮屏自动收紧**：`@media (max-height: 810px)` 自动压缩表单间距、顶栏与 Transport 高度，确保笔记本窗口无需滚动即可操作主按钮。
- **窄屏适配**：`@media (max-width: 1150px)` 精简按钮内边距与间距，防止顶栏按钮拥挤截断。

---

## 6. 深度与层级（Depth & Elevation）

- **舞台聚光**：`.stage` 使用极淡角色色径向聚光 + `18px` 点阵建筑暗纹，托起中央画布而不抢夺视线。
- **磨砂浮层分层**：顶栏/弹窗使用 `backdrop-filter: blur(20px–22px)` + `--glass-rim` 内顶/内底细高光，明确区分浮层与底板。

---

## 7. 克制微交互与禁止事项（Do's and Don'ts）

- **要做**：
  - 统一曲线变量：`--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`、`--ease-lens: cubic-bezier(0.22, 1, 0.36, 1)`、`--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1)`。
  - 完整尊重 `@media (prefers-reduced-motion: reduce)`，减弱或关闭全部动画与位移。
  - 所有交互控件保留清晰 `:focus-visible` 焦点环与键盘快捷键响应。
- **禁止**：
  - 禁止修改 `VoiceStageEngine.ts`、`bubbleRenderer.ts`、`alphaPass.ts`、`canvasPass.ts` 的像素绘制或编码逻辑。
  - 禁止新增重型前端动画/UI 依赖。
  - 禁止对 `Pixi` 跨代升级或破坏现有 `smoke.ts` 选择器（如 `.studio .stage`、`.dialog .updates`）。

---

## 8. 响应式与视口底线（Responsive Behavior / Viewport Floors）

- 支持桌面常见视口（`1280×720` 至 `4K`）流畅缩放；矮屏与窄屏分别走 `@media (max-height: 810px)` 与 `@media (max-width: 1150px)` 优雅紧凑布局。

---

## 9. Agent 提示词速查（Agent Prompt Guide）

- 唯一开发入口：`app/studio/`（前端 Vue 3）与 `app/src-tauri/`（Rust）。
- 视觉样式集中收口在 `app/studio/studio.css` 与 `app/studio/theme.ts`。
- 验证入口：
  - 前端：`npm --prefix app run lint && npm --prefix app run test && npm --prefix app run build`
  - 完整验证：`npm run verify`（注：若本机默认 Cargo 镜像 TLS 异常，先按 `HANDOVER.md` 检查离线缓存配置）。
