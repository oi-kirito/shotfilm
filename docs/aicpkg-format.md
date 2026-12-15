# .aicpkg 项目包格式

## ShotFilm 自己的 .aicpkg（已实现）

`.aicpkg` 是一个 zip 文件，里面有：

| 路径 | 说明 |
| --- | --- |
| `manifest.json` | 小索引：`{format:"aicpkg", app:"shotfilm", version:1, data_format:"shotfilm-project-case", data_version:1, title, description, cover_url, exported_at, counts, media_bytes, missing_media}` |
| `project.json` | 完整项目数据，字段和案例包（`.shotfilm-case.zip` 的 manifest）完全一样：`project / workspace{scripts, episodes, project_assets, clips, fragments, clip_versions, fragment_versions} / assets / canvas / runs / media[] / external_urls / missing_media` |
| `media/<image|video|audio>/<hash><ext>` | 媒体文件，不压缩。每条 `media[]` 记录 `path / kind / sha256 / size / source_urls` |

写包是单遍完成的：媒体边拷贝边算 sha256，`project.json` 和 `manifest.json` 放在最后写（zip 读取靠文件尾部的目录，写入顺序不影响）。如果项目里有媒体文件在本机已经找不到，不会整包失败，会记进 `missing_media`，前端给出提示。

导入时会做这些处理：
- 所有实体 id（项目、剧集、素材、片段、分镜、画布节点里引用到的 id）都重新生成；
- 媒体 URL 改写成新的本地地址；
- 按 sha256 和文件大小校验完整性；
- 项目名后面加「 - 导入」。

接口：
- `POST /api/v1/projects/{id}/package`：开始收集，返回 `{job}`
- `GET /api/v1/project-packages/jobs/{job_id}`：查进度，返回 `{stage, percent, message, elapsed_sec, done, error, filename, project, counts, warnings}`
- `GET /api/v1/project-packages/jobs/{job_id}/file`：下载，下载完后服务端删除临时文件
- `DELETE /api/v1/project-packages/jobs/{job_id}`：丢弃（用户取消保存时调用）
- `POST /api/v1/projects/import-package`：multipart 上传 `.aicpkg` 或 `.zip`，返回 `{job}`，之后同样轮询进度
- `POST /api/v1/projects/{id}/duplicate`：复制项目。在库里直接深拷贝，媒体用硬链接（同盘秒级完成、不占额外空间），两边互不影响；名字加「 - 副本」

## SHUO Canvas 的 .aicpkg（已实现：导入 + 导出）

代码：`backend/app/api/project_package.py` 的 `_shuo_manifest` / `_adapt_shuo`（导入）、`_write_shuo_package`（导出）。

### 包结构

| 路径 | 说明 |
| --- | --- |
| `manifest.json` | `{schemaVersion: 2, packageKind: "aiCanvas.projectPackage", exportedAt, appVersion: "0.8.16", project: {type: "story", projectId, projectName}, projectFile: "project/project.json", assets: [{localPath, archivePath, size, sha256}], warnings: []}` |
| `project/project.json` | 完整项目，约 3MB JSON |
| `assets/<localPath>` | 媒体。`archivePath = "assets/" + localPath`，不压缩 |

`localPath` 的几类目录（样本里的数量）：

| localPath | 内容 |
| --- | --- |
| `data/assets/original/<sha256>.png` | 从素材库拖进来的原图（2） |
| `output/gen_<日期>_<序号>.png` / `.mp4` | 生成的原图、视频（36） |
| `output/_derived/display/<名>.display.jpg` | 原图的展示图（12） |
| `output/_derived/thumb/<名>.thumb.jpg` | 原图的缩略图（12） |
| `output/VideoThumbs/vthumb_<hash>.jpg` | 视频封面（20） |

**引用方式**：JSON 里的 URL 写成 `"/" + localPath`（如 `imageUrl: "/output/_derived/display/gen_20261121_0027.display.jpg"`），同时很多对象另带 `localPath / originalLocalPath / displayLocalPath / thumbLocalPath / posterLocalPath`，不带前导 `/`。导入时先找原图（`originalLocalPath`→`localPath`），找不到或校验失败再退到展示图。

### project.json 字段树（截断示例）

```
payloadVersion: 1
feature: "story"                      # 剧本工作室项目；画布项目暂不支持
project:
  id: "story-1795177985617-423by"   title: "未命名剧本"   createdAt / updatedAt: 毫秒时间戳
  ui: {view, step: 1|2|3, selectedEpisodeId, selectedClipId, …}      # 只是界面状态
  data:
    project:                          # 剧本本体
      scriptMode: "plot" | "narration"        aspectRatio: "16:9"
      videoStylePrompt / videoStyle / customVideoStylePrompt: "真人写实 · 电影感 · 冷色调"
      planning: {episodeCount: 3, sceneMaxSeconds: 15, promptMode: "minimax-h3"}
      setting: "# 故事设定\n\n## 背景\n…"          # 故事设定（Markdown）
      logline / summary / coreHook / targetAudience / storyType: 字符串（样本多为空）
      chapters: [{id: "episode-1", title: "第 1 集：…", content: "### 场1-1\n日 内 …"}]
      plotScript / narrationScript / compiledScript.fullText: 全剧剧本
      originalCreative: "雪中悍刀行 大雪龙骑下江南"      # 用户最初的想法
      collaboration: {stage, idea, workflow{documents, tasks, modelSettings, proposal…}}  # AI 协作过程
      backgroundTasks: [...]                  # 生成任务记录（导入时忽略）
    assets: [                                 # 角色 / 场景 / 道具，共 24 个
      {id: "character-character-1-7kqxb9", ref: "character-1", kind: "character"|"scene"|"prop",
       name, role, description, voiceDescription, occurrences: "第1集、第2集", sourceChapterIds: ["episode-1"],
       prompt, imageUrl, baseAppearanceId,
       appearances: [                          # 多形象：同一个场景的「日间 / 夜间」、角色的不同服装
         {id: "appearance-…", ref: "character-1-appearance-1", name: "素衣轻装", description, prompt,
          imageUrl, referenceImageUrl, generatedImage{localPath, originalLocalPath, displayLocalPath, originalWidth, …},
          generatedImages[], activeIndex}]}]
    episodes: [
      {id: "episode-1", number: 1, title: "第一集：孤身入局", synopsis, hook, assetIds[], assetRefs[],
       script: {scenes: [{heading, characters, body}], fullText},
       status: "待拆分" | "失败" | …,  videoModelId,
       sceneStoryboard: {protocol: "scene-director-edit-v2", plan: [...]},   # 分镜规划（导入时不用）
       clips: [                                # 分镜片段
         {id, number, title: "片段01", durationSec, script, creativeIntent,
          shots: [{durationSec, visual, camera, dialogue, voiceover, audio, assetUsages[]}],
          assetUsages: [{assetRef: "character-4", appearanceRef: "character-4-appearance-1"}], assetIds[],
          promptMode: "minimax-h3",
          prompt: "subject_definitions:\n&lt;Subject 1&gt; 是角色 赵宣素，… <span class=\"ref-pill\" data-asset-id=\"story-asset:<assetId>:<appearanceId>\" …>赵宣素 · 灰袍古剑</span> …",
          generation: {status, provider, modelId, requestInput{prompt, generationParams, inputs}},   # 上次出片参数
          video: {results: [{url, localPath, posterLocalPath, thumbUrl, …}], activeIndex}}]}]
    clipFrames: []
```

提示词是 **HTML 富文本**：普通文字做了 HTML 转义（`&lt;Subject 1&gt;`），素材引用是 `<span class="ref-pill" data-asset-id="story-asset:<素材 id>:<形象 id>">标签</span>`。

### 导入映射

| SHUO | ShotFilm |
| --- | --- |
| `project.title` | 项目名 + 「 - 导入」 |
| `videoStylePrompt` | `config.style_prompt`；按关键词推 `prod_style`（真人→realistic，3D/动漫→3d）和 `style_key` |
| `aspectRatio` | `config.aspect_ratio` / `ratio` |
| `scriptMode` | `config.script_mode`：narration → 旁白，其余 → 对白 |
| `planning.sceneMaxSeconds` | `shot_tier`：≥13 → 15，否则 10 |
| `setting / originalCreative / 剧本` | 按关键词推题材 `type`（修仙/玄幻/穿越/科幻/乡村/都市，默认历史古代） |
| `compiledScript.fullText` | 剧本原文（summary 的 `raw_text`） |
| `setting` | summary 的 `story_setting`（完整故事设定），`logline` 为空时取它的第一句 |
| `logline / storyType / targetAudience / coreHook` | summary 的 `one_sentence_story / story_type / target_audience / core_hooks` |
| `originalCreative` | `config.seed_text` |
| `episodes[]` | 分集：`number→index`，标题去掉「第一集：」前缀，`script.fullText→script_text`；状态：无片段→pending，部分出片→partial，全部出片→ready，有分镜未出片→storyboard |
| `assets[].appearances[]` | **每个形象一条项目素材**：基础形象（`baseAppearanceId` 或第一个）用原名，其余叫「名（形象名）」。描述优先取形象的，角色把 `role` 放在最前，`voiceDescription` 追加为「声音：…」；所在集数取 `sourceChapterIds`，没有再看各集 `assetIds` 和 `occurrences` |
| 形象图 | 素材 `image_url` + 一条 `Asset` 记录（宽高取 `originalWidth/Height`），`referenceImageUrl` 进 `ref_urls` |
| `clips[]` | 片段：`number→index`，`durationSec`，提示词转换后作为片段提示词，`assetUsages / assetIds / 提示词里的胶囊` 合并成 `referenced_asset_ids` |
| `clips[].shots[]` | 每个镜头一条分段：`visual→body/prompt`，`camera`，`dialogue`（没有再用 `voiceover`），`audio→sound` |
| `clips[].video.results` | `activeIndex` 指的那条 → 片段当前成片，其余 → 历史版本；**同一个文件（sha256 相同）只留一份** |
| 提示词胶囊 | `名字[creative-asset:<项目素材 id>]`（我们的格式，工作台和画布都能识别）；找不到对应素材的只留标签文字 |
| 画布 | 不导。打开项目画布时「剧本工坊」卡片会自动整理素材组，点集数就能把分镜放上画布 |

**不导入的内容**：`collaboration`（AI 协作对话和中间稿）、`backgroundTasks`（任务记录）、`sceneStoryboard`（分镜规划过程）、`generation`（上次出片的模型参数，SHUO 用的是它自己的 ComfyUI 工作流）、`ui`（界面状态）、视频封面图（我们的工作台直接显示视频）。

**媒体处理**：只解出 JSON 里真正引用到的文件，边读边校验大小和 sha256（不会把 205MB 整包读进内存，样本导入约 7 秒）。
- 同一账号有一个按 sha256 存放的媒体池（`static/generated/<用户>/media-pool/`），项目目录里用硬链接：重复导入同一个包会直接复用，不占双份空间；任何一个项目「彻底删除」素材只删自己的链接，不影响别的项目。
- 单个文件缺失或校验失败不会让整包失败：形象图会改用 SHUO 的展示图，实在没有就把素材设为「待生成」、片段设为「待出片」，并在导入完成后逐条提示（哪几个文件、为什么）。

### 导出映射（「收集为 SHUO 格式」，接口 `POST /projects/{id}/package?format=shuo`）

按样本的字段结构生成，样本里出现的字段都会写上（离线比对：`project / asset / appearance` 三层字段与样本完全一致，`episode` 少 `sceneStoryboard`，`clip` 少 `generation`）。

| ShotFilm | SHUO |
| --- | --- |
| 项目素材 | `assets[]`，每条一个「基础形象」；图片放到 `data/assets/original/<sha256>.<ext>` |
| 分集 | `episodes[]` + `project.chapters[]`，id 为 `episode-<N>` |
| 片段 + 分段 | `clips[]`，每个分段一个 `shot` |
| 片段当前成片 + 历史版本 | `video.results[]`，视频放到 `output/sf_<hash>.mp4`，并用 ffmpeg 抽一帧做 `output/VideoThumbs/vthumb_<hash>.jpg` 封面（抽不出就留空） |
| 提示词 `名字[creative-asset:id]` | HTML 转义 + `ref-pill` 胶囊 |
| summary | `setting`（有 `story_setting` 用它，否则用一句话故事 / 类型 / 观众 / 核心梗拼成 Markdown）、`logline`、`targetAudience`、`coreHook` |

**推断的字段**（样本里看得到但不知道 SHUO 是否强制，按样本的值或合理默认值填）：
- `collaboration` 只写 `{stage: "confirmed", idea, draft, brief, directions}`，没有 `workflow / conversations / proposal`；
- `episode.status` 写「待拆分」/「已拆分」，样本里只见过「待拆分」「失败」；
- `episode.script.scenes` 写空数组（场次拆分 SHUO 打开后可以重新做）；
- 片段 `id` 按样本格式 `episode-split:<项目>:episode-<N>:<时间戳>:1:scene-1-clip-<K>` 生成；
- `videoModelId` 固定 `aicanvas/minimax-h3`，`promptMode` 固定 `minimax-h3`；
- 没有 `sceneStoryboard`、`generation`、`backgroundTasks` 的具体内容。

还没在 SHUO 本体里实际打开验证：需要在 SHUO 0.8.16 里导入一次导出包确认。

### 离线自检结果（2026-11-22，样本 `未命名剧本.aicpkg`）

| 步骤 | 结果 |
| --- | --- |
| 导入 SHUO 样本 | 6.8 秒。3 集、27 条项目素材（角色 6 / 场景 11 / 道具 10，其中 3 条是多形象拆出来的）、14 张形象图、10 个片段、7 个有当前成片、2 条历史版本（另有 11 条重复出片记录已合并）、10 个分段；提示词里的胶囊全部转换，没有残留 HTML |
| 重复导入同一个包 | 23 个媒体文件全部从媒体池复用 |
| 导出成 SHUO 格式 | 4.6 秒，116MB |
| 导出包再导入 | 集数、素材、片段、提示词（忽略 id）、素材引用全部一致 |
| 人为损坏 1 张原图 + 1 个视频 | 原图自动改用展示图，视频那个片段变为「待出片」，导入完成后给出具体文件名提示 |


## 导入流程补充（2026-11-23）

- 任务进度 `stage`：`read`（读取包）→ `assets`（整理素材 / 分镜）→ `images`（解包形象图）→ `clips`（解包片段成片）→ `persist`（写库）→ `done`；取消为 `cancelled`。
- 重复导入：读包索引得到来源项目 id（SHUO `manifest.project.projectId` / 本格式 `source.project_id`），和已有项目的 `config_json.package_source`（来源 id 的哈希）或旧导入的 `shuo_project_id` 比对。命中时任务停在 `stage=duplicate`、`job.duplicate={id,title,updated_at,count}`，前端调 `POST /api/v1/project-packages/jobs/{id}/decision {action: new|cancel}`；15 分钟不选按取消。另存的新项目名带导入时间。
- `job.failures=[{kind,name,reason}]`：逐条列出没导进来的媒体 / 形象图 / 成片及导入后的状态（前端摘要可展开、可复制）。
- `job.counts` 增加 `characters / scenes / props / images / clips_with_video / shots`。
- 导入的 SHUO 片段没有结构化 `shots`，工作台据此显示「来自 SHUO」提示；点「重新生成」（= AI 调整，`POST /episodes/{id}/clips/prompts`）后按我们的格式重写，提示自动消失。
