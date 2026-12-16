# Allegro Voice Studio

在 Windows 上试听《Project SEKAI》角色语音，预览 Live2D 动作与口型，单条或整组导出视频和台词。

[下载最新正式版](https://github.com/Yu-allegro/allegro-voice/releases/latest) · [使用与验收说明](app/src-tauri/验收说明.md) · [第三方声明](THIRD_PARTY_NOTICES.md)

## 快速开始

1. **安装**　使用 Windows x64 和 WebView2。下载 `AllegroVoice-<版本号>-win-x64.zip`，解压到可写目录，双击 `AllegroVoice.exe`。发布页的独立 EXE 供应用内更新使用。
2. **载入语音库**　首次使用点「同步语音库」。从 1.x 迁移时，先在空库欢迎页点「导入 1.x 资源缓存」。导入会复制资源，保留原文件，旧设置和登录会话不会迁移。
3. **试听**　搜索角色、台词或编号，点选台词播放，拖动波形跳转。可切换服装和背景，拖动角色、滚轮缩放，或编辑对话气泡。
4. **导出**　选择画幅、格式和保存目录。导出视频需要 FFmpeg，可在设置中指定 `ffmpeg.exe`，或将其所在目录加入 `PATH`。试听和导出台词无需 FFmpeg。

## 导出与中断恢复

| 用途 | 选择 |
| --- | --- |
| 日常播放、剪辑 | MP4，默认使用 BT.709 有限范围 |
| 透明背景合成 | WebM 或 MOV（ProRes 4444），自动移除背景 |
| 批量保存 | 「导出整组」按每条语音的默认服装和原台词生成视频，另存 TXT 和 JSON |

**成功导出会替换同名文件。** 默认输出目录为系统「视频」下的 `AllegroVoice Studio`。

整组导出中断后，选回原分组、目录和格式，确认之前的文件仍在、导出设置与上次一致，再点「按当前设置从第 … 条继续」。Studio 只保留最近一次进度。数据版本或语音顺序改变后无法继续。点「导出整组」会从第一条重新开始。

## 更新与恢复

- **获取新语音**　点「同步数据」。升级应用不会同步语音库。
- **升级应用**　打开「设置与更新」→「检查更新」。启动时自动检查默认关闭。正式版只接收更高版本的 2.x 正式版。
- **恢复旧版**　更新只替换主程序。若新版无法启动，可运行安装目录下 `Studio-backup-*` 中的 `AllegroVoice.exe`。设置和资源保存在 `%LOCALAPPDATA%\com.allegro.voice.studio`。

## 本地开发

本仓库仅维护 Studio 2.x。Vue 3 界面、时间轴和 Live2D 舞台位于 [app/studio](app/studio)，Tauri 2 桌面端和 Rust 后端位于 [app/src-tauri](app/src-tauri)。

在 Windows x64 上安装 Node.js 22.12+、npm、Rust MSVC 工具链、Visual Studio C++ 生成工具、Windows SDK 和 WebView2。以下命令均在仓库根目录执行。

```powershell
npm --prefix app ci   # 安装依赖
npm run verify        # 前端测试、类型检查、构建及 Rust 测试
npm run dev           # 重建前端并启动桌面应用
npm run build:win     # 打包到 app/release
```

Tauri 会嵌入 `app/dist-studio`。修改界面后，若直接运行 Cargo，请先执行 `npm run build`。

<details>
<summary>启动、导出与回归测试</summary>

仅为测试进程设置 `ALLEGRO_PREVIEW_SMOKE_DIR`，指向独立临时目录的绝对路径。启动程序后，查看该目录中的 `report.json` 和导出文件。**切勿使用日常配置目录。**

空目录可测试启动。在测试目录的 `data-cache` 中准备语音 7441 或 7348，并将 FFmpeg 和 ffprobe 加入 `PATH`，可测试播放、跳转、台词和三种视频格式。

每次最多启用一种附加模式。

| 环境变量 | 准备与检查 |
| --- | --- |
| `ALLEGRO_TEST_IMPORT=1` | 用全新目录测试复制本机 1.x 缓存 |
| `ALLEGRO_TEST_GROUP=1` | 缓存完整分组，测试 1080p、30 fps 的 MP4 批量导出 |
| `ALLEGRO_TEST_COLOR=1` | 缓存 7450，导出后运行 `node scripts/check-studio-color.mjs <测试目录>`，检查色彩标签、帧数和 RGB 均值 |
| `ALLEGRO_TEST_BENCH=1` | 缓存 7441 或 7348，导出后运行 `node scripts/check-studio-bench.mjs <测试目录>`，检查跳转、360p 重复渲染、4K60 ProRes 和二进制回退 |
| `ALLEGRO_TEST_STRESS=1` | 缓存 7441 所在整组，使用空输出目录生成 1,000 段 320×180、每段 15 帧的 ProRes 视频 |

`readyMs` 从 WebView 导航计时至界面挂载、语音库载入完成。`sendMs` 包含等待 FFmpeg 的时间，可能与渲染重叠。比较重复渲染结果时，保持运行环境、资源、设置和 FFmpeg 版本一致。可用 `AllegroVoice.exe --software-rendering` 启用 WARP，预览较慢，WebView 配置独立。

以下两项测试各使用一份含 7441–7461 的临时配置副本。动作回归测试可能联网补齐资源。

```powershell
# ALLEGRO_TEST_FIXTURE 指向缓存基准测试副本
npm run test:rust -- cached_batch -- --ignored --nocapture

# ALLEGRO_REPAIR_FIXTURE 指向动作与表情测试副本
cargo test --locked --release --manifest-path app/src-tauri/Cargo.toml repair_motion_fixture -- --ignored --nocapture
```

</details>

<details>
<summary>版本发布与更新校验</summary>

同步根目录和 app 下的 `package.json`、`app/package-lock.json`、`app/src-tauri/Cargo.toml` 和 `Cargo.lock` 的版本号。推送 `v2.<minor>.<patch>` 标签触发发布，可带预发布后缀。手动运行分支工作流只构建和测试。

同一次构建须向 GitHub Releases 上传两个独立文件，文件名须与下方一致。

- `AllegroVoice-<version>-win-x64.zip`
- `AllegroVoice-Studio-<version>-win-x64.exe`

用户确认更新后，程序按 GitHub 提供的大小和 SHA-256 校验文件，无独立发布者签名。新进程启动失败时，程序会尝试恢复原文件。可用以下命令检查公开更新源。

```powershell
cargo test --locked --release --manifest-path app/src-tauri/Cargo.toml check_public_release_feed -- --ignored
```

</details>

## 授权与声明

作者 Y.M.Z（[Yu-allegro](https://github.com/Yu-allegro)）。原创代码采用 [MIT 许可证](LICENSE)。第三方 SDK、字体和界面素材归各自权利人所有，详见[第三方声明](THIRD_PARTY_NOTICES.md)。

本项目供个人学习、预览和非商业创作使用，与 SEGA、Colorful Palette、Crypton Future Media 及 Live2D Inc. 无隶属关系。
