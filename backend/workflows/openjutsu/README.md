# OpenJutsu 单角色替换适配

## 来源

- 上游：[D3voz/openjutsu](https://github.com/D3voz/openjutsu)。
- `simple.api.json` 是 2026-11-05 下载的上游原始导出，未修改。
- 下载地址：`https://raw.githubusercontent.com/D3voz/openjutsu/main/workflows/simple.api.json`。
- SHA-256：`24dc5b8ef45788c839beb96b617b404308ddfd8921e89cfd9008442ad29a666a`。
- 上游 MIT 许可证随文件保存在 `LICENSE`。自定义节点和模型各自的许可证独立，不因应用为 MIT 就自动允许全部用途。

## 本轮支持边界

支持此导出的 Simple 单角色模式，不是 Advanced 多角色模式。默认替换 SAM 找到的主要人物，尚未提供手动点选人物或多人对应 UI。画布用一个视频生成节点，选择 `OpenJutsu · 角色替换`，接一条 `source_video` 原视频连线和一条 `reference` 目标角色图连线。

当前复用的视频预处理固定取开头最多 5 秒、24fps，并保留原音轨或为无声视频补静音。长片应先选定并裁出待验证片段，不会直接替换整条 30 秒视频。首轮默认 480p，可选 736p；其余分辨率、时长、普通提示词优化入口在此模式不适用。

角色形象由图片决定；Qwen 自动描述图像和镜头，SAM 跟踪并构造遮罩。适配器只注入源视频、角色图、随机种子和替换清晰度，不覆盖 Qwen/SAM 提示词，不重建原图的参考槽位。默认保留上游导出的 no-lip-sync 与遮罩配置；哭戏嘴型和面部表情是否足够接近，必须用素材实测，不作保证。

选择此工作流时自动使用 `remote` 连接池。云端的最终视频通过现有任务轮询回传。结果选择跳过遮罩预览图片；设置了输出节点时只读取该节点，避免把中间图片当成视频。

## 仙宫云准备

先准备能从 ShotFilm 后端访问的 ComfyUI 服务地址，不是 Jupyter 或云控制台地址。不要把未设访问保护的 ComfyUI 暴露到公网。需要凭据时通过安全通道配置，不把密钥写进仓库或发在公开日志中。

上游要求 ComfyUI 0.41.2+；需要的主要节点包：

- [comfyui-h3-oneclick-swap](https://github.com/D3voz/comfyui-h3-oneclick-swap)
- [ComfyUI-MiniMaxH3-Context-Loop](https://github.com/ethanfel/ComfyUI-MiniMaxH3-Context-Loop) 0.7.3+
- [ComfyUI-Fantastic-MiniMaxH3-PromptBuilder](https://github.com/Adudeguyman/ComfyUI-Fantastic-MiniMaxH3-PromptBuilder)
- [ComfyUI-KJNodes](https://github.com/kijai/ComfyUI-KJNodes)
- [ComfyUI-VideoHelperSuite](https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite)

具体模型文件按工作流和预检输出为准，共 7 个模型引用。现有本机是 RTX 3060 Ti 8GB，未在本机安装上述新增依赖或启动推理。云端显存、内存、模型与自定义节点未核验前，不能宣称云环境可运行；不能只根据显卡名称判断就绪。

在 `backend` 目录运行只读检查：

```powershell
.venv/Scripts/python.exe -m scripts.openjutsu_preflight
.venv/Scripts/python.exe -m scripts.openjutsu_preflight --base-url "https://YOUR-COMFYUI-ENDPOINT"
```

第一条离线列出全部节点和模型要求。第二条只读 `/object_info`、`/queue`、`/system_stats`，报告缺节点、缺模型、无法确认的模型及队列、显存信息，**不提交生成、不上传用户素材**。`ready` 只表示元数据检查通过，不保证 Python 依赖、CUDA 内核和模型文件完整，仍须小片实测。

云实例确认后，在 ShotFilm 设置中添加远程 ComfyUI 实例并测试连接，导入此 API 工作流，输出类型选视频，输出节点为 `67`。旧后端进程或已打包桌面客户端需要更新到本次代码后才包含适配。

## 当前测试素材

- 原视频：用户提供的 `backend/static/uploads/1018/芝士糊了吧-心疼卯卯宝贝了 萌娃哭戏 卯卯 小姑奶奶 宝宝哭戏演技炸裂的瞬间 萌娃_7703665077216100795.mp4`。
- ffprobe：约 30.046 秒，1024×576，24fps，带音轨。
- 镜头概览：`output/character-swap-source-contact.png`。
- 两张原始角色设定图已原样备份为 `output/character-swap-inputs/character-1.png`、`character-2.png`，避免临时目录清理后丢失。
- 待用户确认：哪个角色对应哪个视频人物、首轮待替换时间段。
- 未提交任何云端任务，未覆盖原视频，也没有产出或宣称产出替换视频。

## 验证

`test_comfy_fields.py`、`test_comfy_reference_slots.py` 使用真实上游导出检查字段注入、保留图结构、单参考限制和源视频上传。`test_comfy_history_errors.py` 检查视频结果不误选遮罩图。`test_openjutsu_preflight.py` 检查依赖元数据判定。前端单测与 Playwright 验证角色替换入口、源视频槽位、参考图、清晰度和桌面/窄屏展示；这些是模拟服务回归，不等于真实模型效果测试。
