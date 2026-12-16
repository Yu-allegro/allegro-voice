# Allegro Voice Studio 2.x

本仓库只维护 Studio 2.x。历史版本封存在本地 Git 分支 archive/v1。除非用户明确要求查阅历史，请从以下入口开展开发。

- 界面和播放逻辑在 app/studio，入口为 main.ts 和 Studio.vue。
- 时间轴和数据类型在 app/studio/lib，Live2D 舞台与画布编码在 app/studio/stage。
- 桌面窗口、资源管理、导出和应用更新在 app/src-tauri/src。native.ts 封装前端调用。
- app/public 和 app/build 提供运行资源和图标。保留第三方声明。
- .cache、app/release、app/dist-studio、app/src-tauri/target 和本地安装目录是缓存或产物，不作为开发依据。

从仓库根目录执行 npm --prefix app ci 安装依赖。使用 npm run verify 验证，npm run dev 启动。日常修改无需在本地重复打包。发布时优先通过 GitHub Release 工作流生成 Windows x64 产物，供应用内更新使用。仅在需要本地安装包时运行 npm run build:win。Tauri 会嵌入前端构建结果，修改界面后先重新构建前端。

发布使用 v2.<minor>.<patch> 标签，可带预发布后缀。保留 ZIP 和独立更新 EXE 的命名约定。测试导入、更新或导出时使用独立的临时配置目录，保护用户的真实缓存和作品。
