# ShotFilm

**[下载 Windows 安装包（x64）](https://github.com/oi-kirito/shotfilm/releases/latest/download/ShotFilm-Setup.exe)** · [免安装 ZIP](https://github.com/oi-kirito/shotfilm/releases/latest/download/ShotFilm-Portable-x64.zip) · [版本说明与校验值](https://github.com/oi-kirito/shotfilm/releases/latest) · [在线体验](https://mj.kiritoai.cn/)

一款由 [oi-kirito](https://github.com/oi-kirito) 独立开发的 AI 影像创作工作台。创作者可以从一段故事开始，拆分剧本和分镜，复用角色、场景与道具设定，逐镜生成视频，最后合成整集短片。

## 在 Windows 上开始使用

选择一种方式即可。桌面版免登录，项目保存在本机。网页版登录后使用，项目与桌面版分开存放。

- **安装版**　下载 `ShotFilm-Setup.exe`，运行后按向导选择安装位置。
- **免安装版**　完整解压 `ShotFilm-Portable-x64.zip`，打开文件夹中的 `ShotFilm.exe`。升级时先退出旧版，将新版解压到新目录。

首次创作前，在「模型服务」中连接自己的模型。安装包不含服务密钥或调用额度。想先体验剪辑和导出，可以直接导入下面的练习项目。

### 桌面版使用 Gemini（0.8.1 起）

打开「模型服务 → Gemini 内置 → 登录 Gemini」，在专用 Chrome 或 Edge 窗口中登录 Google。看到 Gemini 对话框后关闭该窗口，或在 ShotFilm 0.8.2 及以上版本中点「已登录，关闭窗口并检查」。窗口关闭后才会开始检查，显示「已连接」即可使用。登录状态保存在本机独立的浏览器目录中，过期后需重新登录。无需安装浏览器插件或单独启动服务。

可在项目中选用「Gemini 内置文本」或「Gemini 内置文生图」，也可以分别设为默认。使用时，提示词和对话内容会发送给 Gemini 网页版，文生图暂不支持参考图。文本和生图共用并发上限，默认 5 路，可调到 1–10 路。实际速度和可用额度取决于账号和网络。

### 连接 ComfyUI（0.8.3 起）

先启动 ComfyUI，再打开「模型服务 → ComfyUI」。首次打开可直接填地址，已有机器时点「再添加一台」。

| ComfyUI 在哪里 | 桌面版怎么连 |
| --- | --- |
| 本机 | 默认端口点「连接本机」。其他端口直接输入数字，例如 `8000`。 |
| 局域网 | 输入另一台电脑的 IP，例如 `192.168.1.8`，默认端口为 `8188`。也可以填 `192.168.1.8:8000`。请先确认对方已允许局域网访问。 |
| 云端 | 粘贴 ComfyUI 访问网址，核对下方预览后点「连接」。使用晨羽智云账号管理开关机时才需配置该平台的 Key。 |

连接成功后会自动扫描已保存的工作流。选择需要的工作流点「导入」，也可以直接导入 API 格式 JSON。扫描不会启动云机或生成图片、视频。使用网页版时，请填写 ShotFilm 服务器能访问的地址。

## 90 秒上手 ShotFilm

跟着科幻短片《敲门》，从导入剧本、设定角色和拆分分镜，一路做到整集预览与导出。

https://github.com/user-attachments/assets/e8da3500-0a83-4932-90a3-deb9e50379e2

**[下载完整视频（1080p · 中文讲解）](https://github.com/oi-kirito/shotfilm/releases/download/tutorial-90s/ShotFilm-90s.mp4)** · **[下载《敲门》跟练包](https://github.com/oi-kirito/shotfilm/releases/download/tutorial-90s/Knock-practice.zip)**

从视频 **00:33** 开始跟练。解压后，在首页选择「导入项目」→「导入项目包」，打开 `敲门.aicpkg`。示例已包含分镜、提示词和视频，无需调用模型即可预览和导出。

## 从一次改镜头看项目实现

| 创作中的问题 | 处理方式 | 相关源码 |
| --- | --- | --- |
| 多个镜头共用一个角色，改动后要全部重做吗？ | 画布合并各输出节点的上游依赖，按拓扑顺序检查输入签名，复用仍然有效的结果。 | [画布界面](frontend/src/pages/ProjectCanvas.tsx) · [任务调度](backend/app/services/canvas_graph.py) |
| 前一镜换版后，下一镜还在用旧画面吗？ | 核对相邻镜头的尾帧与参考图引用，标记需要复核的衔接位置。 | [分镜连续性](backend/app/services/continuity.py) |
| 不同画幅与帧率的素材怎样导出？ | 预检分镜素材，用 FFprobe 读取参数，再用 FFmpeg 统一规格并按顺序合成 MP4。 | [视频合成](backend/app/services/video_concat.py) |

## 项目结构

| 目录 | 用途 |
| --- | --- |
| [frontend](frontend) | React 19、TypeScript、React Flow 和 Vite 构建的创作界面 |
| [backend](backend) | FastAPI、SQLAlchemy、模型服务、任务执行和媒体处理 |
| [admin](admin) | 模型、任务、用户与系统配置管理界面 |
| [desktop](desktop) | Electron 桌面客户端 |
| [miniprogram](miniprogram) | 微信小程序客户端 |
| [docs](docs) | 生成流程、镜头衔接和项目包格式说明 |

## 在本机启动 Web 版

以下命令适用于 Windows PowerShell，本次后端验证使用 Python 3.13，前端构建使用 Node.js 24。视频处理需要 FFmpeg 和 FFprobe。首次试用可以用 SQLite，生成图片或视频需要自行配置对应的模型服务。

### 1. 启动后端

在仓库根目录执行以下命令。

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
Copy-Item .env.example .env
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8100
```

打开 [健康检查](http://127.0.0.1:8100/api/v1/health) 确认服务可用。开发环境未设置 `SECRET_KEY` 时，进程重启后需要重新登录。长期运行时应在本地 `.env` 配置独立的随机密钥。

### 2. 启动创作界面

在仓库根目录再打开一个终端。

```powershell
cd frontend
npm.cmd ci
npm.cmd run dev -- --host 127.0.0.1
```

访问 [创作工作台](http://127.0.0.1:5173)，首次使用请注册。在「模型服务」中配置需要的渠道和模型。使用外部模型时，素材可能发送至所选服务商并产生费用。

### 3. 可选组件

- 管理端在 `admin` 目录下运行同样的 npm 命令，默认使用 [5174 端口](http://127.0.0.1:5174)。在后端本地环境配置 `ADMIN_BOOTSTRAP_EMAILS` 指定管理员邮箱，重启后端使其生效。
- 自行构建 Windows 桌面版时，请准备好上面的前端和后端依赖，并将 `ffmpeg`、`ffprobe` 加入 PATH。进入 `desktop` 目录后依次执行 `npm.cmd ci` 和 `npm.cmd run package`。安装包生成在 `desktop/release`。
- 使用微信小程序前请在 `miniprogram/utils/config.js` 设置自己的 HTTPS 后端地址。
- 运行端到端测试前请准备独立测试账号并配置 `SHOTFILM_E2E_USER` 和 `SHOTFILM_E2E_PASSWORD`。

## 验证

前端和管理端分别在各自目录执行 `npm.cmd run build`。后端可以在 `backend` 目录运行以下测试。

```powershell
.\.venv\Scripts\python.exe -m pytest -q tests/test_desktop_defaults.py tests/test_canvas_batch_run.py tests/test_episode_export_continuity.py tests/test_video_concat.py
```

## 公开版本说明

仓库包含应用源码、测试和通用配置示例。运行数据、真实凭据、私有部署脚本、自动更新源、在线案例库和额外语音素材包没有随源码分发。语音试听与复刻等依赖这些素材的功能需要自行提供获授权的资源。第三方组件的版权与许可说明保留在对应目录中。
