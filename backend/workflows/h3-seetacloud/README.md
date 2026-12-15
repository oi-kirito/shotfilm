# MiniMax H3 视塔云 8 步参考视频

`ref2va8.api.json` 从 ShotFilm 已有的 H3 工作流适配：纠正服务器模型目录，选用匹配的 8 步 LoRA 与调度步数，移除样例图片，输出节点为 `285`。不覆盖既有四步工作流。

本次服务器通过 `/object_info` 核验了全部节点和模型名称；随后通过 ShotFilm 实际执行 Qwen 生图 → H3 视频 → 成片。首轮 864×480、24fps、约 5.17 秒，三个节点成功。元数据核验本身不能代替真实执行。

H3 提示词按输入方式区分：

- Ref2VA：`subject_definitions`、`summary`、`retention_analysis`、`detailed_description`、`overall_soundscape`、`non_diegetic_music`。
- T2VA / I2VA / FL2VA / L2VA：三字段 `integrated_multimodal_description`、`overall_soundscape`、`non_diegetic_music`；关键帧模式补相应首尾对齐。
- 动作和声音用英文，原对白保留在 `<d>[Chinese] …</d>`；说话人固定绑定参考人物。
- 人设参考不自动当作首帧；单镜头不擅自扩展多镜头，时长从生成节点传入。

提示词规则参考并按 ShotFilm 的节点参数重新实现，没有直接引入另一个工作台的运行代码：

- [剧流 Studio](https://github.com/JerrIsTheBesta/AI-Short-Drama-Studio)，核验提交 `3bf38a616889f5961fc4bcdec33c95b7991b1d16`，MIT。
- [H3 Skill](https://github.com/JerrIsTheBesta/AI-Short-Drama-Studio/blob/3bf38a616889f5961fc4bcdec33c95b7991b1d16/src/skills/h3-prompt-writing/SKILL.md)。
- [参考模式格式](https://github.com/JerrIsTheBesta/AI-Short-Drama-Studio/blob/3bf38a616889f5961fc4bcdec33c95b7991b1d16/src/skills/h3-prompt-writing/references/ref-en.txt)。
- [镜头视频执行规则](https://github.com/JerrIsTheBesta/AI-Short-Drama-Studio/blob/3bf38a616889f5961fc4bcdec33c95b7991b1d16/src/skills/shot-video.md)。

实测发现并修复：远程轮询网络异常时误传 `retry_after_sec` 给 `progress_only`，造成远端仍在生成、ShotFilm 却报执行器异常。现使用 `poll_after_sec` 保留原 prompt_id 等待，不重复提交。
