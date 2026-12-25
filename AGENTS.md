# Allegro Voice Studio 2.x

只维护 Studio 2.x。仅在用户明确要求查阅历史时访问本地分支 `archive/v1`。

## 开发入口

- `app/studio/main.ts` 和 `Studio.vue` 是界面和播放入口，`app/studio/native.ts` 封装前端对 Tauri 的调用。
- `app/studio/lib` 管理时间轴和数据类型，`app/studio/stage` 负责 Live2D 舞台与画布编码。
- `app/src-tauri/src` 负责桌面窗口、资源管理、导出和应用更新。
- `app/public` 和 `app/build` 提供运行资源和图标。保留第三方声明。

在仓库根目录运行 `npm --prefix app ci` 安装依赖。Tauri 会嵌入前端构建结果，修改界面后用 `npm run dev` 重新构建前端并启动桌面应用。

## 开发与发布约束

- 不以缓存或产物为开发依据，包括 `.cache`、`app/release`、`app/dist-studio`、`app/src-tauri/target` 和本地安装目录。
- 测试导入、更新或导出时使用独立的临时配置目录，保护用户的真实缓存和作品。
- 发布使用 `v2.<minor>.<patch>` 标签，可带预发布后缀。优先通过 GitHub Release 工作流生成应用内更新所需的 Windows x64 产物，保留 ZIP 和独立更新 EXE 的命名约定。仅在需要本地安装包时运行 `npm run build:win`。

## 完成标准

- 界面与样式改动前先读 [DESIGN.md](DESIGN.md)，优先复用 `app/studio/studio.css` 中的 Design Tokens（间距、圆角、字阶、控件高度与语义色），避免散写魔术数字；一次只检查和修正单个现有视图的明确问题，保留既有功能与日系演播台特色，不动 `app/studio/stage/` 绘制与编码链路。
- 改动后对照工作区 `../.agents/skills/pjsk-design-craft/references/ui-review.md` 检查深浅主题、窗口缩放、对齐与溢出（留存截图于会话目录，不入库）。
- 代码改动须通过根目录的 `npm run verify`（前端 lint、前端测试、前端构建和 Rust 测试），并在实际目标环境验证所改行为。遇阻时在任务和沙箱允许的范围内换方法继续，说明仍未验证的部分及原因。
