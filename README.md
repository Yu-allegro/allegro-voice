# Allegro Voice

Project SEKAI 语音预览与离线录制桌面工具。

`by Y.M.Z` ([Yu-allegro](https://github.com/Yu-allegro)) · `MIT`

---

## 概览

面向生日、纪念日与日常主界面语音的轻量桌面播放器，不依赖 Unity 运行时，打开即可预览 Live2D 演出并离线导出成片。

- **舞台预览**：还原游戏内档案与主界面氛围，支持透明背景、纯色幕布与自定义背景图；支持切换 2D 服装、自由缩放构图、拖动进度条定位与实时修改台词框文本。
- **离线导出**：单遍 60fps 渲染输出 MP4 以及带透明通道的 WebM / MOV，提供横屏、竖屏与多种清晰度，支持单条录制与整组批量导出（附带原文文本）。
- **开箱即用**：Windows 发布包已内置独立后端，无需额外配置 Python 环境。

---

## 使用方式

### 下载成品

前往 [Releases](https://github.com/Yu-allegro/allegro-voice/releases) 下载 Windows 安装版或便携版。

- 导出视频需要本机具备 `ffmpeg`（加入系统 `PATH`，或在软件设置中手动指定路径；Windows 可通过 `winget install Gyan.FFmpeg` 安装）。
- 发布包暂未签名，首次运行如遇系统拦截提示，选择继续运行即可。

### 从源码运行与构建

环境要求：`Node.js 22+` · `Python 3.10+` · `ffmpeg`

```bash
npm --prefix app ci
pip install -r backend/requirements-dev.txt

# 验证并启动开发模式
npm run verify
npm run electron:dev

# 构建冻结后端与 Windows 安装包
npm run build:backend
npm --prefix app run build:win
```

---

## 说明与许可

- 本项目仅供个人学习、预览与非商业创作使用，与 SEGA、Colorful Palette、Crypton Future Media、Live2D Inc. 及相关版权方无任何关联。
- 原创源码采用 [MIT License](LICENSE) 开源；项目包含的第三方 SDK、字体与界面素材仍归各自权利方所有，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
