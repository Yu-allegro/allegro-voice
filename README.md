# Allegro Voice Studio

在 Windows 上试听《Project SEKAI》角色语音，预览 Live2D 动作与口型，单条或整组导出视频和台词。

[下载最新正式版](https://github.com/Yu-allegro/allegro-voice/releases/latest) · [使用与验收说明](app/src-tauri/验收说明.md) · [第三方声明](THIRD_PARTY_NOTICES.md)

## 快速开始

1. **安装**　使用 Windows x64 和 WebView2。下载 `AllegroVoice-<版本号>-win-x64.zip`，解压到可写目录，双击 `AllegroVoice.exe`。发布页的独立 EXE 供应用内更新使用。
2. **载入语音库**　首次使用点「同步语音库」。从 1.x 迁移时，先在空库欢迎页点「导入 1.x 资源缓存」。导入会复制资源，保留原文件，旧设置和登录会话不会迁移。
3. **试听**　搜索角色、台词或编号，命中行会高亮。空格播放或暂停，上下方向键切换条目，左右方向键微调进度。按 M 静音、L 切换循环，悬停扬声器调节试听音量。可切换服装和背景，拖动角色、滚轮缩放，或编辑对话气泡。
4. **导出**　选择画幅、格式和保存目录。导出视频需要 FFmpeg，可在设置中指定 `ffmpeg.exe`，或将其所在目录加入 `PATH`。试听、导出台词、保存 WAV 语音和 PNG 画面无需 FFmpeg。

## 数据来源与许可

点顶栏「数据来源」查看当前主数据和游戏资源版本，或选择下次同步优先使用的来源。

| 内容 | 来源 |
| --- | --- |
| 版本信息、台词、角色和服装列表 | [MoeSekai](https://metadata.pjsk.moe/jp/versions/current_version.json)、[MoeSekai GitHub](https://github.com/StarMoe-org/moesekai-masterdata-jp)、[Team Haruki](https://github.com/Team-Haruki/haruki-sekai-master) 或 [Kotori 8823](https://github.com/kotori8823/sekai-master-db)，备用表须匹配数据和资源版本 |
| 资源索引、语音、模型、背景和动作 | 日服官方服务、MoeSekai 资源镜像。优先使用缓存，默认自动切换，也可指定只用其中一项 |
| 本地快照 | 选择含 `active-snapshot.json` 的目录并保存，再点顶栏「本地快照」。缺少的资源可能需要联网补齐 |

主数据默认自动测速择优，手动指定的首选来源在下次同步时生效。点「立即测速」可查看各服务延迟及版本状态。游戏资源设置在下次获取资源时生效。若官方服务返回 403，可将游戏资源设为「自动」或「仅 MoeSekai 镜像」。镜像版本不匹配时请保留现有缓存，稍后重试或使用完整快照。

「设置与更新」里的「关于与许可」列出主要组件、素材、项目链接和许可。点「许可全文」可离线查看本项目 MIT 许可、第三方声明及随包提供的前端组件许可。

## 导出与中断恢复

| 用途 | 选择 |
| --- | --- |
| 日常播放、剪辑 | MP4，默认使用 BT.709 有限范围 |
| 保存当前语音或画面 | 「保存语音 WAV」或「保存画面 PNG」，透明 PNG 需先切换到透明背景 |
| 透明背景合成 | WebM 或 MOV（ProRes 4444），自动移除背景 |
| 批量保存 | 「导出整组」按每条语音的默认服装和原台词生成视频，另存 TXT 和 JSON |

导出完成后，展开右侧报告可查看每条语音的绘制、传输和写入耗时。部分步骤同时进行，各项耗时不能直接相加。

**成功导出会替换同名文件。** 默认输出目录为系统「视频」下的 `AllegroVoice Studio`。

整组导出遇到单条错误会跳过并保留可复制的失败清单。重新选择相同分组、目录和格式后，确认已导出的文件仍在，点「沿用上次设置」即可补做失败项并继续未完成的条目。画幅、帧率、尾延、气泡、背景和构图等设置有变化时会提示。恢复自定义背景需重新选择同一张图片。旧版进度没有画面参数，续传前请核对当前设置。

Studio 只保留最近一次整组进度。数据版本或语音顺序改变后无法继续。点「导出整组」会从第一条重新开始。

在「设置与更新」查看资源占用。「清理旧索引与原始包」保留已解包资源。「清空语音缓存」还会清除已解包资源，下一次使用时需要重新加载。两种操作均保留当前索引。背景图上限为 20 MiB，内置背景、气泡开关、尾延和视频格式会随偏好保存。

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

默认测试完成后运行 `node scripts/check-studio-alpha.mjs <测试目录>`，对比 WebM、MOV 首帧和舞台 PNG 的透明度、边缘颜色及方向。每次最多启用一种附加模式。

| 环境变量 | 准备与检查 |
| --- | --- |
| `ALLEGRO_TEST_IMPORT=1` | 用全新目录测试复制本机 1.x 缓存 |
| `ALLEGRO_TEST_GROUP=1` | 缓存完整分组，测试 1080p、30 fps 的 MP4 批量导出 |
| `ALLEGRO_TEST_COLOR=1` | 缓存 7450，导出后运行 `node scripts/check-studio-color.mjs <测试目录>`，检查色彩标签、帧数和 RGB 均值 |
| `ALLEGRO_TEST_BENCH=1` | 缓存 7441 或 7348，导出后运行 `node scripts/check-studio-bench.mjs <测试目录>`，检查跳转、360p 重复渲染、4K60 ProRes、二进制回退及 1080p60 / 4K60 MP4 |
| `ALLEGRO_TEST_STRESS=1` | 缓存 7441 所在整组，使用空输出目录生成 1,000 段 320×180、每段 15 帧的 ProRes 视频。可用 `ALLEGRO_TEST_COUNT` 指定 1–1,000 条，默认 1,000 条 |

**新旧版本对照**　分别用同一份样本的独立副本运行两个版本。测试报告中的 `samples` 记录每条语音的分阶段耗时（毫秒），画面传输与绘制可能重叠。使用装有 PyAV 和 NumPy 的 Python 运行 `python scripts/check-studio-stress.py <旧版测试目录> <新版测试目录>`。短测追加 `--count 42` 等实际条数。脚本逐帧检查透明度和亮度、色度（各通道每帧 PSNR 至少 50 dB），并检查帧时间、音频采样值和时长。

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

可选的 CNB 镜像只存放发布产物。首次启用时按以下步骤配置。

1. 在 CNB 创建公开仓库，初始化 README，确保 `main` 分支已有提交。创建仅限此仓库、具有 `repo-release:rw` 权限的访问令牌。
2. 在 GitHub 仓库 Settings → Secrets and variables → Actions 中，将令牌存为 Secret `CNB_TOKEN`。不要将令牌写入代码或聊天。
3. 在已登录 GitHub CLI 的维护者电脑上运行一次 `node scripts/cnb-release.mjs setup`。它生成 Ed25519 密钥并通过标准输入写入 GitHub Secret `STUDIO_UPDATE_KEY`。保留这个密钥，换钥后旧客户端将无法验证新清单。
4. 在同一 Actions 设置页添加 Variable `STUDIO_CNB_REPO`，值为 `组织路径/仓库名`，不含域名。未设置时只发布到 GitHub。

标签构建先发布 GitHub，再向 CNB 同步 EXE、ZIP，最后覆盖 `studio-index` 标签中的 `latest.json`。不要删除该标签。首次发布后，关闭代理并退出 CNB 登录，验证 `https://cnb.cool/<组织路径>/<仓库名>/-/releases/download/studio-index/latest.json` 和对应版本 EXE 均可下载。已有 GitHub 单源客户端可通过原更新渠道或手动下载 ZIP 迁移。

双源客户端优先验证 CNB 清单的 Ed25519 签名。清单不可用或没有新版时再查 GitHub API。下载失败时改用 GitHub，两个下载源共用本次检查确定的大小和 SHA-256。GitHub API 回退沿用原有信任机制。新进程启动失败时，程序会尝试恢复原文件。可用以下命令检查公开更新源。

```powershell
cargo test --locked --release --manifest-path app/src-tauri/Cargo.toml check_public_release_feed -- --ignored
```

</details>

## 授权与声明

作者 Y.M.Z（[Yu-allegro](https://github.com/Yu-allegro)）。原创代码采用 [MIT 许可证](LICENSE)。第三方 SDK、字体和界面素材归各自权利人所有，详见[第三方声明](THIRD_PARTY_NOTICES.md)。

本项目供个人学习、预览和非商业创作使用，与 SEGA、Colorful Palette、Crypton Future Media 及 Live2D Inc. 无隶属关系。
