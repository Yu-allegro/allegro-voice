# Allegro Voice · 设计系统规范（DESIGN.md）

> 确立基线：2026-12-22 · 视觉路线：**舞台暗房 × 角色聚光演播台（PJSK Refined Studio）**（Operate + Experience 融合模式）

---

## 1. 视觉主题与氛围（Visual Theme & Atmosphere）

- **产品形态**：基于 Tauri + Vue 3 + PixiJS v7 + Live2D Cubism 5 的 Project SEKAI 语音播放器、字幕气泡预览与离线批量透明视频导出工作台。
- **设计模式（Operate + Experience）**：演播台工具面板退后，Live2D 舞台画布居中成为视觉主角；26 位角色代表色（`--character`）通过 `themeFor()` 自动校准文本对比度后，克制点亮播放键、激活项、进度波形与舞台微光。
- **气质关键词**：精准、克制、电影感暗房、清晰的实色控台、绝不干扰视频帧画面与录制性能。

---

## 2. 色彩与语义角色（Color Palette & Roles）

| 语义角色 | 浅色模式（Light） | 深色模式（Dark） | 用途 |
| :--- | :--- | :--- | :--- |
| 底板画布 (`--ground`) | `#ecf1f7` | `#080b12` | 外框底色与低频背景 |
| 抬升主面 (`--paper`) | `#fafcfe` | `#111622` | 主面板、气泡背景混色基色 |
| 实色面板 (`--panel`) | `#f6f8fc` | `#0e131e` | 顶栏、两侧控台、舞台工具栏与播放栏 |
| 抬升表面 (`--surface`) | `#ffffff` | `#182030` | 次要按钮、分段滑块、弹窗与音量浮层 |
| 输入凹槽 (`--field` / `--field-hover`) | `#eef2f7` / `#e7edf5` | `#161d2c` / `#1c2538` | 输入框与导航轨、悬停底色 |
| 主文字 (`--ink`) | `#131c2e` | `#f0f4fc` | 标题、台词正文、主控件文案 |
| 次文字 (`--muted`) | `#56657c`（提升对比度） | `#98a7c0`（提升对比度） | 说明标签、未选中项、时间码副标 |
| 发丝描边 (`--line`) | `rgba(15, 23, 42, 0.1)` | `rgba(255, 255, 255, 0.09)` | 区域分割、控件轮廓 |
| 角色强调 (`--character` / `--a`) | 默认 `#29bba8`（随角色切换） | 同源文字色自动提亮（相对亮度 `>= 0.38`） | 播放主键、波形进度、开关、焦点环 |
| 柔和选中 (`--soft`) | `mix(character 13%, paper)` | `mix(character 16%, paper)` | 当前分组/台词选中底色 |
| 透明棋盘 (`--checker-a/b`) | `#e6ebf1` / `#f8fafc` | `#182030` / `#202a3d` | 透明背景导出预览底纹 |

---

## 3. 排版规则（Typography Rules）

- **界面字体栈**：`'Segoe UI Variable Text', 'Segoe UI Variable', 'Microsoft YaHei UI', 'Yu Gothic UI', system-ui, sans-serif`（基准 `13px`，行高 `1.55`）。
- **气泡台词字体**：内嵌原版 `FOT-RodinNTLGPro-DB`（`/game-ui/fot-rodinntlgpro-db.otf`），用于画布气泡实时还原。
- **字阶规范**：
  - 品牌字标：`.brand` `17px` / 750（`-0.03em`）；
  - 分区标题：`h2` `13.5px` Semibold；
  - 常规控制与台词项：`13px`；
  - 提示/时间码/徽章：`11px–12px`。
- **数字对齐**：播放时间码（`.transport time`）、缩放百分比与批量进度数字一律启用 `font-variant-numeric: tabular-nums`。

---

## 4. 组件样式与状态（Component Stylings）

- **播放与导出主键（`.primary` / `.play`）**：角色代表色填充 + 顶部微高光 + 柔色投影；自动根据亮度计算黑白前景色（`--button-ink`），悬停轻抬、按压 `scale(0.96)`（圆钮 `0.94`）。
- **次要按钮（`.border`）**：`--surface` 实色底，配 `1px` 的 `--line` 描边，悬停切换为 `--field-hover` 与 `--edge`。
- **自定义开关（`input[type="checkbox"]`）**：演播台胶囊滑块，勾选态染角色强调色，滑块走 `--ease-lens` 阻尼过渡。
- **波形进度条（`.transport .wave`）**：180 根 RMS 能量柱实时高亮已播部分，拖拽范围滑块平滑定位。
- **对话框（`.dialog` / `.onboarding-dialog`）**：居中实色浮层，使用 `@starting-style` 从 `scale(0.96) + translateY(10px)` 柔和淡入，配合分段导航 `.settings-nav`。

---

## 5. 布局与留白节奏（Layout Principles）

### Apple HIG 布局原则与 Design Tokens

沿用 PJSK 日系演播台的角色色与三栏布局，两侧控台可折叠，中央舞台优先占用剩余空间。借鉴 Apple HIG 的留白、层级和对齐原则，保留现有窗口外观，不仿制 macOS 窗框。下列尺寸为本项目的 CSS 像素值。

| 类别 | 变量（定义在 `.studio`） | 对应值（px） |
| --- | --- | --- |
| 间距 | `--space-1`、`--space-1-5`、`--space-2`、`--space-2-5`、`--space-3`、`--space-3-5`、`--space-4`、`--space-5`、`--space-6` | 4、6、8、10、12、14、16、20、24 |
| 圆角 | `--radius-xs`、`--radius-sm`、`--radius-md`、`--radius-lg`、`--radius-xl`、`--radius-pill` | 6、8、10、12、14、999 |
| 字阶 | `--text-2xs`、`--text-xs`、`--text-sm`、`--text-base`、`--text-md`、`--text-lg`、`--text-brand`、`--text-hero` | 10、11、12、13、13.5、16、17、20 |
| 控件、顶栏、舞台工具栏、播放栏 | `--control-h`、`--header-h`、`--bar-h`、`--transport-h` | 32、54、46、62 |

- 以 4px 为基本单位，8px 为常用节奏。紧邻元素间留 4–6px，同组控件间留 8px，分区内边距优先用 12–16px，大块留白用 20–24px。
- 用 10–12px 标注辅助信息，13px 显示正文，13.5px 半粗体区分分区标题，16–17px 用于品牌，20px 用于欢迎标题。
- 顶栏按钮、图标按钮与来源切换器外框统一高 32px，垂直中心对齐。切换器内边距 2px，滑块与选项等高。

---

## 6. 深度与层级（Depth & Elevation）

- **Crisp Native Desktop Studio** 以实色 `--panel` 承载顶栏与侧栏，使用 1px 的 `--line` 分隔区域。弹窗与音量浮层使用 `--surface`、`--edge` 描边和投影，弹窗遮罩为 `rgba(8, 12, 22, 0.56)`。
- **舞台**使用 18px 间距的低对比度点阵，画布以细描边和投影与底板分层。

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

- 最小桌面基线为 `1280×720`。在 `1080×720`（125% DPI 等效测试视口）也要展开两侧栏，用长日文分组名与说话人名检查 `.bar` 的 `scrollWidth <= clientWidth`。
- 面包屑单行省略，分组名和说话人名的收缩系数分别为 1 和 2，悬停可读全文。保留至少 8px 弹性间隔，缩放、音量与右栏切换按钮不得侵入 `.controls`。仅裁切文字，音量浮层可向工具栏下方展开。
- `@media (max-height: 810px)` 将顶栏和播放栏分别收紧至 50px 和 56px，表单间距降至 8px，台词区高 22vh。顶栏控件仍高 32px。
- `@media (max-width: 1150px)` 将来源选项及顶栏描边按钮左右内边距收至 9px，品牌字降至 16px，播放栏间距收至 3px。两项媒体查询可同时生效。

---

## 9. Agent 提示词速查（Agent Prompt Guide）

- 唯一开发入口：`app/studio/`（前端 Vue 3）与 `app/src-tauri/`（Rust）。
- 视觉样式集中收口在 `app/studio/studio.css` 与 `app/studio/theme.ts`。
- 验证入口：
  - 前端：`npm --prefix app run lint && npm --prefix app run test && npm --prefix app run build`
  - 完整验证：`npm run verify`（注：若本机默认 Cargo 镜像 TLS 异常，先按 `HANDOVER.md` 检查离线缓存配置）。
