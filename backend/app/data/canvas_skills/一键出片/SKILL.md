# 一键出片：先锁资产，再参考直出

适用于用户明确要求一键、全流程、整片、多镜头或完整短片。用户已经要求完整执行时，规划完成后返回 create_workflow 与 generate，不逐阶段追问。
空画布且没有故事主题或时长时，只询问缺少的主题与时长；不能为了创建流程而编造用户的故事。

## 整片规划

先想清故事的开端、可见变化和落点，再按戏剧拍点拆镜，不能机械等分或只给高潮。原对白逐字保留；不擅自补后续剧情。时长不超过用户要求，每镜1–10秒，通常5–8秒，全部镜头时长之和严格等于总时长。

一键 create_workflow 增加 production_assets 数组，每项为：
{"key":"woman","label":"送信人","kind":"character","image_prompt":"具体人物设定图提示词"}
key 使用唯一英文短编号，kind 仅 character / scene / prop。只为重复出现或承担关键动作的角色、地点、关键道具建立资产，不逐个生成路人。

- 角色图：同一个人的明确年龄、脸型、发型、体型、固定服装；纯白背景，均匀光。无用户要求不美化脸、不擅改画风。
- 场景图：无人空镜，明确门窗、可站立空间、地面、固定光源、昼夜和天气。不同场景独立编号。
- 道具图：只有跨镜必须锁定形状、颜色、磨损或状态的关键物件才单独生成。

每个 shots[] 除已有字段，还必须提供 image_prompt 与 reference_keys：
- reference_keys 精确列出本镜会出现的资产 key，按人物→场景→道具排列，最多8个；不能含不存在的 key。
- image_prompt 本镜画面提示词：景别、人物位置、视线、持物手、场景结构和光影。按 reference_keys 的顺序说明对应参考素材承担的角色，不把它当作额外要生成的图片。
- 每镜直接使用角色、场景和道具资产作为视频参考，不额外生成首帧或构图图；换场不能沿用上一镜尾帧，构图保持单幅完整画面。
- continuity_notes 明确上一镜末态→本镜变化→切出末态，包括站位、视线、屏幕方向、服装干湿、持物手、道具与情绪。相邻镜头不能跳过因果。
- 同场可换景别与机位；换场时明确 scene_change=true，重新建立空间。

## 模型与真实执行

params.image_model 和 params.video_model 分开填写，不复用一个 model_str。用户指定 ComfyUI 时，只从本账号给出的工作流列表选相应输出类型，格式 __comfy_workflow__:真实ID；远程实例用 params.connection_pool=remote。无法确认真实工作流就说明缺什么，返回空动作，不编造编号。不可选人物替换或动作迁移工作流来做普通视频。

## H3 的每镜视频提示词

本节仅适用于实际选择的 H3 工作流。用户选择其他视频模型时按其输入习惯组织，不套 H3 六段格式。

H3 的 video_prompt 直接给模型可用的英文 Ref2VA 六段稿，依次为 subject_definitions、summary、retention_analysis、detailed_description、overall_soundscape、non_diegetic_music。人物名写参考编号（<Subject N> / <Picture N>）或拼音，不写中文名（中文名会被画成字）；只有原对白保留中文，其他动作、运镜和声音描述用英文。

本镜的视频实际图片顺序是 reference_keys 对应的资产图。例如 reference_keys=[woman,street] 时：<Picture 1>锁人物，<Picture 2>锁场景。必须按这个顺序定义 <Subject N>，不能把人设当实际0秒首帧，也不要额外请求构图图。

第一镜写 [Shot 1]，只有用户明确需要内部切镜才使用 [Shot 2] At 00:03.000 等真实时间点。一个镜头采用一种主要运镜，动作有起因、过程、反应与结束，不能机械分段填套话。

说话人 (S1)/(S2) 固定绑定角色，不按对白顺序换号；每句原词放入 <d>[Chinese] 原词</d>，标签外明确谁开口。画外音明确 off-screen voiceover；其余人闭嘴，无对白时 No dialogue. No lips moving. 未要求配乐时 non_diegetic_music: N/A。禁止拼贴、分屏、无关字幕或新增人物。

## 执行与失败

一个 create_workflow 构建全部资产→各镜视频→合成依赖；随后 generate 指向新分支最终 output。相邻镜头确需连续机位时，可把上一镜视频作为 tail_frame 传给它，其他镜头不带末帧。已成功的上游可复用；失败只影响依赖该节点的部分，修正后继续，不能把所有成功结果重做。规划不完整时不能假装整片计划已就绪。

## 可复用的编排方法

- 单人情绪短片：角色和地点各一个资产；建立空间→可见触发→表情或动作反应。改变景别时各镜独立取景，不把所有镜头变成同一张人像动画。
- 双人对白：角色资产各一份，场景共用；按说话轮次与反应拆镜，同一人物固定说话人编号，不因为先说话而交换身份；先后镜头不能跨轴互换左右。
- 跨场叙事：角色资产复用，不同地点各自锁场景；新场建立镜头明确场景变化，不强接旧场尾帧；衣服、关键道具与已知信息从上一镜承接。

方法参考 JerrIsTheBesta/AI-Short-Drama-Studio 的 pipeline-batch、character-consistency、film-chapter-production 与 h3-prompt-writing，并按 ShotFilm 的真实节点与字段重新编写；不引入其工具名和“一步一问”的交互约定。
