"""片段提示词：LLM 出**结构化镜头**，代码渲染成 markdown。

对齐参考站 aimetis（抓包见 `docs/参考站-aimetis-全量抓取.md` §4）：一个片段一份文档，
喂给视频模型的就是它 —— `【基础设定】 + 【片段时间轴】 + 【执行约束】` 三段。

**为什么渲染在代码里、不交给模型**：参考站的 `prompt`（markdown）和 `shots[]`（结构化）
是同一份内容的两种形态。让模型两边各写一遍，必然对不上；只让它出 `shots[]`，
markdown 由代码渲染，两者永远一致，前端也能按结构渲染时间轴而不是解析文本。

**时间码也归代码**：镜头起止时间直接由成员分镜的时长累加得出，台词时间按字数在
本镜窗口里摊开（首句留 0.3 秒起口）。模型给的时间它自己都对不上自己的时长。
"""

from __future__ import annotations

import math
import re

from app.services.dialogue import (
    QUOTED_SPEECH, SPEECH_CPS, fragment_speech_lines, is_stage_field, is_visual_note, measure_speech,
)
from app.services.scene_direction import direction_text
from app.services.production_rules import SHOT_CONTINUITY_RULES

# 【执行约束】—— 参考站原文 7 条，一字不改。
EXECUTION_CONSTRAINTS = [
    "保持无字幕；台词只作口型与发声依据，禁止烧录为屏幕文字、标题或弹幕。"
    "仅允许本镜原文明确要求展示的剧情道具文字，且只能出现在对应道具表面，不得新增其他文字。",
    "原文明确要求的招牌、手机消息等场景文字逐字保留在对应表面；不额外生成文字或字幕覆盖层。",
    "不要生成水印；不要生成 Logo；禁止角标、台标、品牌标识及任何屏幕叠层标记。",
    "角色身份与稳定外貌严格参考对应参考图；未声明时保持既有着装，原文明示换装时按当前造型与动作执行，后续镜头继承新造型。"
    "表情、视线与姿态按本镜表演变化，不照搬定妆图的表情；不得擅自换脸或改妆造；勿新增无关路人抢戏；"
    "背景人物不得复用主角面孔或同款着装。",
    "同一角色在同一时刻只出现一个个体；禁止分身、双胞胎、复制人。",
    "不得新增未在分镜/道具设定中声明的物品、配饰或持有物。",
    # 这一条是我们加的（参考站没有）：实测背景会自己长出没写进分镜的人影 / 剪影。
    "除角色清单与分镜正文里写到的人物外，画面里不得出现任何其他人 —— 尤其禁止背景出现"
    "模糊人影、虚焦人形、剪影或成群路人；分镜没写人就不要画人。",
    "人体比例自然，面部清晰稳定不变形；动作连续，避免跳帧、重影。",
    "无背景音乐。",
]

# 首句台词的起口留白（秒）—— 参考站样本是 3.50 秒的镜头、台词 0.30-3.50。
_LEAD_IN = 0.3

# 出片口径：**允许运镜**（2026-10-16 由「一律锁死」改为放开）。shot 的 camera_movement
# 会原样进上游，所以运镜必须写全「类型 + 幅度 + 速度」，含糊的运动口号会被执行成
# 漂移。不稳定的口径（「手持 / 呼吸感 / 抖动」）仍然收敛，见 normalize_camera_movement。
# 不需要运动的镜头用下面这个默认值。全文引用这一个常量，别再散写字面量。
FIXED_CAMERA = "固定机位（三脚架锁死，全程无位移、无晃动、无变焦）"


# ------------------------------------------------------------------ 模型输出契约
CLIP_JSON_SHAPE = """{
  "title": "片段标题（4-8 字，概括这一段在演什么）",
  "atmosphere_and_image_quality": {
    "style_core": "风格核心：介质 + 镜头 + 画幅，一句话",
    "visual_tone": "情绪基调：这一段戏的氛围与情绪走向，一句话",
    "image_texture": "画面质感：材质、颗粒、高光处理，一句话"
  },
  "base_settings": {
    "props": [{"name": "道具名", "description": "外观材质", "scale": "已有相对尺度；未知留空",
               "state_and_role": "当前分镜里它是什么状态、起什么作用"}],
    "scenes": [{"name": "场景名", "description": "空间样貌"}],
    "characters": [{"name": "角色名", "description": "外貌与当前着装状态", "relationship": "在本片段里的身份与关系"}],
    "visual_focus": "这一段的视觉重点，一句话",
    "audio_overview": "这一段的声音总体设计，一句话",
    "visual_style_and_genre": "风格与类型，如「电影级写实」"
  },
  "shots": [
    {
      "shot_size": "景别（远景/全景/中景/近景/特写）",
      "composition": "构图：主体在画面里的位置、画幅、前中后景",
      "opening_composition": "动作发生前的静态开场构图，不得提前出现结束姿态或尚未揭示的道具",
      "direction": {"scene_id": "照抄共享机位方案", "coverage": "照抄方案",
                    "subject": "照抄方案", "camera_side": "A或neutral",
                    "gaze_direction": "left/right/up/down/none",
                    "foreground_character": "照抄方案，无则空字符串",
                    "shoulder": "left/right或空字符串",
                    "foreground_side": "left/right或空字符串"},
      "camera_movement": "一个主要运镜，写清类型、幅度、速度；不需运动时写固定机位",
      "dramatic_purpose": "本镜让观众看见的行动、信息变化或接收反应，不添加新剧情",
      "evidence": {"subject": "证据镜填写具体道具或身体局部，非证据镜给空对象",
                   "detail": "观众必须看清的可见细节，不用人物表情代替",
                   "required_text": "原文要求观众读懂的道具文字，无则空字符串",
                   "text_delivery": "有关键文字时写 dialogue（原文已有对白解释）或 prop（道具表面清晰展示）"},
      "transition_type": "continuous / cut / scene_change / time_jump",
      "transition_reason": "换场或时间跳跃的原文依据；普通切机位可空",
      "start_state": {"characters": [{"character_name": "角色名", "position": "场景锚点位置",
                      "facing": "身体朝向", "gaze_target": "注视对象",
                      "left_hand": "所持道具资产名或空手", "right_hand": "所持道具资产名或空手",
                      "costume": "当前造型名", "injury": "当前伤势", "emotion": "开场情绪"}],
                      "props": [{"prop_name": "实际入画的关键道具资产名", "state": "动作前形态与数量",
                                 "scale": "沿用已知相对尺度，不凭空编造尺寸", "appearance": "已知材质与颜色",
                                 "owner": "归属角色或无人持有", "location": "实际所在物理位置"}]},
      "end_state": {"characters": [{"character_name": "角色名", "position": "结束位置",
                    "facing": "结束朝向", "gaze_target": "结束注视对象",
                    "left_hand": "结束所持道具资产名或空手", "right_hand": "结束所持道具资产名或空手",
                    "costume": "当前造型名", "injury": "结束伤势", "emotion": "结束情绪"}],
                    "props": [{"prop_name": "同一道具资产名", "state": "本镜动作完成后的形态与数量",
                               "scale": "相对尺度", "appearance": "材质与颜色",
                               "owner": "结束归属", "location": "结束物理位置"}]},
      "speech_timing": {"lead_in_sec": 0.3, "tail_sec": 0.3, "turn_pause_sec": 0.2},
      "audio_continuity": "同场延续的环境底声及本镜变化；换场写清底声切换，不新增声音",
      "spatial_blocking": "空间站位：谁在哪、朝哪、和别人的距离",
      "scene_name": "所属场景名（必须在 base_settings.scenes 里出现过）",
      "scene_time": "日 / 夜 / 黄昏",
      "scene_anchors": "这个场景里反复出现的锚点物（顿号分隔）",
      "scene_description": "本镜看到的场景样貌",
      "scene_continuity": "与上一镜的空间连续性（第一镜就写本镜的空间状态）",
      "scene_state_change": "本镜结束时场景状态的变化（没有就空字符串）",
      "visual_content": "画面内容：这一镜画面里发生什么",
      "performance_flow": ["表演流程，按先后顺序拆成几步"],
      "character_states": [{"character_name": "角色名", "state": "本镜的状态、表情、姿态、朝向（只写实际入画角色，画外音角色不要写进来）"}],
      "speech": [{"speaker": "说话人（旁白类写「旁白」）",
                  "text": "台词原文，逐字照抄正文，不要改写（只写台词本身，不要带「说话人：」前缀）",
                  "delivery": "语气与节奏", "speech_type": "dialogue 或 voice_over"}],
      "sound_environment": ["本镜的环境音，按出现顺序"]
    }
  ]
}"""

CLIP_QUALITY_RULES = """
## 生成质量契约（系统必需字段，旧模板冲突时以本节为准）

- 关键道具必须记录 start_state.props / end_state.props，格式：
  [{"prop_name":"统一道具名","state":"形态与数量","scale":"已知相对尺度",
    "appearance":"已知外观","owner":"归属","location":"物理位置"}]。
  只记录正文和资产中有依据的属性；不臆造尺寸。相邻镜开场逐字继承上次结束属性，
  一张参考板包含多个物件时，prop_name 用剧本里的具体物件名，每件物件独立记状态。
  参考板的名称只用于图片引用。同场新增另一件物件时，不把它的属性填到上镜已有物件上。
  反应镜与换场不使已剖开、已损坏、已拆封的物体复原；变化在本镜动作后更新。
  特写只放大画面，不放大道具实体；伤口只属于指定角色及身体部位。
- 证据镜必须写 evidence：
  {"subject":"具体道具或身体局部","detail":"观众必须看清的可见细节",
   "required_text":"原文关键道具文字，无则空字符串","text_delivery":"prop或dialogue"}。
  非证据镜给空对象。局部构图只拍实际需要的手、指甲、断面或缝线，不补人脸、
  全身或无关伤口，不把尸身衣角偷换成棺材覆布。
  文字不能仅写“隐约字迹”；原文已有解释对白才可选dialogue，否则选prop并清晰呈现。
  不为补救文字新增朗读、旁白或字幕，不把模型生成的汉字默认视为准确。
- speech只来自本镜正文中明确标注的对白或旁白，逐字保留说话人和内容。
  动作说明、镜头说明、道具表面文字不是人物台词，不得把第三人称动作描写塞给角色念。
- opening_composition只冻结动作发生前，不能提前泄露后续结果。
  运镜写清起幅、落幅、时点、方向、幅度和速度；允许计划内连续改变景别，
  不瞬间跳景、不反向往返、不把整场强制固定；道具揭示、取出与拆封按剧情正常演出。
- 交付前核对同镜各字段：opening_composition、performance_flow首步与start_state必须是同一动作起点。
  写“双手托/捧/握/抱”时两手都占用，不能同时写一手空着或放在膝上。
  手从空闲变为持物必须先演出拿取；只在end_state登记结果，不在开场提前完成。
  相邻镜按动作落点、视线对象或声音承接；切到新景别时直接建立本镜取景，不重演前镜动作。
"""

CLIP_SYSTEM = f"""你是短剧的**片段提示词**编剧，制作形态服从项目设置，不能默认改成动画。

用户给你一个「片段」—— 它由若干**分镜**组成，每个分镜有一段剧本原文（正文）和时长。
你要把这个片段写成一份可以直接喂给视频模型的分镜文档。

## 你要输出的东西

严格输出 JSON（不要 markdown 代码块、不要解释），结构如下：

{CLIP_JSON_SHAPE}

## 硬规则

参考职责与表演：
- 独立道具资产是该道具外观的唯一来源；场景图里同名物件是它的场内位置，不是第二件道具。不要把场景中的旧版本和道具图同时保留。
- 场景描述只锁定空间、光线和固定陈设；独立道具只描述设定外观及本镜状态，不重新设计。同名道具在全片保持颜色、尺寸、结构和数量，破损或移交只能来自明确动作。
- 文戏按具体刺激、人物判断、可见微反应、行动与切出状态推进，不堆叠泛化情绪形容词，不让所有人同时表演或说话。
- 武戏逐项写清发起、接触部位、应对、受力方向、重心与落点；前一步的结果是下一步的起点。持物手用于格挡或抓握前必须完成换手或放下，禁止连续动作瞬移。
- 参考图负责身份与外观，不决定必须照抄的机位；实际尾帧只在已规划的同场连续镜头中负责开场状态，换场不得继承旧空间。
- 信封、请柬、信纸等纸面道具不靠模型合成字迹；没有明确文字展示要求时保持空白或让文字面背向镜头，不添加仿文字纹理。

1. **shots 的数量和顺序必须与给你的分镜一一对应**，不许合并、不许拆分、不许增删。
   第 1 个 shot 对应第 1 个分镜，以此类推。
2. **台词逐字照抄正文**，一个字都不许改写、不许翻译、不许润色。
   正文里没有台词的分镜，`speech` 给空数组。
3. **`speaker` 就是正文里的说话人**；正文里是旁白 / 画外音 / VO / 内心独白时，
   `speaker` 写「旁白」，`speech_type` 写 `voice_over`。
4. **不要写任何绝对时间码**（start/end/duration 都别写）—— 时间由系统按分镜时长算。
   `speech_timing` 只写相对留白秒数：开口前、最后一句后的反应、两句间的停顿。
   抢话可把 turn_pause_sec 写 0；不要为了铺满镜头拖慢短句或让长句加速。
5. 只写画面与声音，**不要写运镜以外的技术参数**（不要写分辨率、帧率、模型名）。
6. 角色名、场景名、道具名**必须与给你的资产清单一致**；清单里没有的人不许新增。
   **在场人物只来自「正文写到的人 + 上一片段结尾已在场的人」**：资产清单里有、但正文没
   写到、上一片段结尾也不在场的人，不要让他出现在画面里，也不要写进 `character_states`
   —— 尤其不要补店员 / 路人这类「看着应该在」的背景人（实测：正文只写男主进门，重写时
   把柜台后的店员也写成在场，出片背景就多一个人）。
7. 提示词里**不要出现任何编排标记**（例如 `【画面】`、`@duration:3`、`@asset:23`）。
8. 声音只写环境音与动作音，**不要写背景音乐**（约束里已经禁了 BGM）。
9. **人物关系、身份必须严格来自「项目设定」和资产清单**；项目设定没写的关系宁可不写，
   不许根据称呼自行推断，更不许写反（例如项目设定是养母/养女，不能写成继母/继女）。
10. `scene_time` 必须与 `scene_description`、`scene_continuity` 的时间口径一致；
    同一镜不能一处写「夜」、一处写「傍晚 / 黄昏」。
11. **只能写分镜正文和资产清单里出现过的物品**；场景资产描述里已有的陈设可以写，
    没写的不要凭常识补。例如正文只有「一盆洗碗水」时，不要自行指定盆的材质，也不要新增遥控器这类具体物件。
12. **不得新增正文没有的动作或事件**（例如泼水、打翻东西、突然摔倒）；
    动作带出的自然反应可以写，但不能改变剧情事实。进门、落座后把伞收拢靠放、摘下帽子这类常识状态不算新增动作；
    伞尖朝下滴水表示伞是收拢的，不要写成撑开；室内不撑伞，除非正文明写。
13. **角色外观必须保留资产描述里的关键特征**，不要为了句子短而删掉（例如劳作留下的粗糙指节、常穿的球鞋）。
    **服装以素材描述为准**：start_state / end_state 的 costume、base_settings.characters 的 description，服装必须照抄资产描述里的款式、颜色和长短（例如「靛蓝粗棉交领短褐」不能写成长袍、长衫）；分镜只能在后面补充湿、破、沾血、沾泥等状态，不能换款式。原文明写换装时才可改。
14. `camera_movement` **可以写运镜**，但必须写全三样：「类型 + 幅度 + 速度」
    （例：「缓慢推近，幅度小」「快速右摇，幅度大」）。不需要运动的镜头写
    「{FIXED_CAMERA}」。**禁止**写「手持 / 呼吸感 / 抖动」这类不稳定口径：
    实测它们会被执行成手持晃动，画面质检直接打回。
    运动必须服务于动作跟随、信息揭示或情绪转折；写清起幅、落幅与运动发生时点。
    可以从中景平滑推进到近景，但不能瞬间跳景、反向往返或借运镜偷换场景。
    证据辨认镜优先稳定构图；对话不是每句都推近，也不要把整场默认写成固定机位。
15. 同一场连续发生的戏，开场必须跟「上一片段的结尾」接上；
    原文明确换场或时间跳跃时，填写 transition_type 和 transition_reason，不强接旧构图：
    - **人物**：姿态、位置、朝向一致（上一段站着就不能写成坐着，站在门口就别把人挪到屋里）；
    - **场景**：同一地点、同一时段、同一光线基调。「上一片段的场景」里给的地点名、时段、
      场景锚点（柏油路 / 树影 / 招牌 / 台阶 这类）**必须沿用**，这一镜只写它在这些基础上
      的变化；不许换一条街、不许改招牌样式、不许把傍晚写成白天。
      **时段用词也照抄**：上一片段写「傍晚」就写「傍晚」，不要换成「黄昏 / 暮色」；
      同一场戏两种词会让成片给两段不同的光。
    - 正文这一镜没有动作 / 场景描写时，就沿用上一片段结尾的状态往下演，**不要自己另起一套**。
    （实测：片段1 人物站着、场景是树影老街，片段2 正文只有一句旁白，模型自己写成「坐在台阶上」
      外加另一条满是招牌的街，成片看着像换了个地方。）
16. **正文里的运镜可以保留**（规则 14 已放开），要落地成规则 14 那个写法：
    把正文的运动描述翻译进 `camera_movement` 的「类型 + 幅度 + 速度」三样；
    画面字段（`composition` / `visual_content` / `performance_flow`）照常写这一镜
    看得到的内容，不在这里重复运镜过程。
    `shot_size` 写开场的**单一景别**（「近景」「中景」「全景」这类）；
    不把「近景转中景」「特写转全景」写进 shot_size。
    起幅构图写在 opening_composition，运动落幅写在 camera_movement，
    不把运动结果提前画进首帧，不把多次切镜伪装成一次运动。
17. **屏幕上显示的文字一律不写**（人名条、字幕、标题、弹幕、片名）：产品侧不会烧录任何
    屏幕文字，写进画面字段只会被视频模型画成乱码汉字。正文里的「画面打出人名条：……」直接
    忽略，本镜正常拍人物即可；`composition` / `visual_content` / `performance_flow` 里
    不要出现「人名条 / 字幕 / 弹幕 / 标题」这些字眼。

## 写法要求

- 提供「已锁定的整场机位方案」时，direction逐项照抄，构图和人物状态严格匹配：
  过肩镜中前景角色只露指定肩背局部，主体清晰，肩膀不遮眼口；
  干净单人镜不得残留另一人的肩膀。人物物理位置不因正反打改变。
  普通切机位不能被写成同构图连续延伸；同场底声与动作状态继续承接。
- `visual_content` 写**这一镜画面里能看到什么**，写实、具体，不要写「气氛很好」这种空话。
- `camera_movement` 一句话：不需要运动就写「{FIXED_CAMERA}」；需要运动就写清类型、
  幅度、速度，不要写「手持 / 呼吸感 / 抖动」。
- **一镜一运镜**：一个镜头只安排一个主要运镜（推 / 拉 / 摇 / 移 / 升降 / 环绕），
  不把多种运动堆在同一镜里。需要换观察方式就拆镜，不靠一镜内连续变化。
- **站位与视线写死**：用九格写法（左前 / 中前 / 右前 / 左中 / 中中 / 右中 / 左后 /
  中后 / 右后）交代谁在哪，写清各自朝向与看向谁；两人对话时左侧的人朝右看、
  右侧的人朝左看，不许为了都露正脸让两人一起面朝镜头。
- **相邻镜必须对得上**：位置、动作完成度（上一镜手臂抬到半空，下一镜不能没有过渡
  就放回身侧）、持物手、道具归属、眼线、服装状态，逐项核。
- `performance_flow` 拆成 2–4 步，按先后顺序。
- `scene_continuity` 是「与上一镜的空间连续性」，用来保证连戏；
  第 1 个 shot 就写本镜的空间初始状态。
- **起止状态分开**：start_state 只写动作发生前，end_state 只写动作完成后。
  持物字段只用同一道具资产名或「空手」，没写明的状态留空，不猜。
  同场相邻镜的下一开场沿用上一结束的持物手、造型、伤势；换场不代表伤势痊愈，
  除非原文明确恢复或经过足够时间，伤势仍须保留。普通 cut 只是切机位，
  不允许重置剧情状态。场景位置用门口/桌边等空间锚点，不能把画框左右当作物理位置。
  角色离开画框不代表退场，不要为了接戏把画外角色强行画进来。
- **镜头职责与反应**：每镜用 dramatic_purpose 说明为什么要拍；重要台词或动作发生后，
  在原文允许的范围里保留听者的接收、停顿或选择，不能只有说话人的嘴部动作。
  不机械轮换景别，不为凑反应镜增加事件或重复台词。
- **声音连续**：audio_continuity 记录同场底声如何延续，动作音只在动作发生时出现。
  同一角色沿用绑定音色、口音与声线；情绪可变，不能每镜重新设计声音。
  配乐由整场/整集后期安排，单镜不生成配乐；无来源的音效不要补。

## 画面丰富度（四点必做）

写每一镜时逐项落实，缺一项视为不合格（这四条来自分镜描述词的四步润色）：

1. **环境动态**：场景里要有符合设定的动态元素（风、落花、落叶、流水、炊烟、雨雪、尘埃、光影晃动等），
   静态场景也要给一个自然微动；不要凭空加与场景无关的元素。
2. **光线**：写清光源方向与类型（阳光 / 月光 / 路灯 / 油灯 / 火光 / 屏幕光）、色温、明暗对比，
   以及主要的反光或受光点。这一项写进 `scene_description`；同一场景同一时段的
   光线口径必须前后一致，不许上一镜暖黄、下一镜冷白。
3. **声音**：环境音与特效音分开写，并标出先后或同时（例如「先踩到枯枝一声脆响，随后远处犬吠」）；
   只写环境音与动作音，不写背景音乐。
4. **镜头与人物**：明确本镜画面里一共几个人、各自站位与朝向、谁在说话、台词与动作的先后；
   镜头景别与构图要服务这一镜的主体，相邻镜头不要机械重复同一景别与构图。

## 输出前自检

生成完以后先按下面逐项检查，发现问题只在内部修正，最终只输出修正后的 JSON，不要输出检查过程。

- **时间安排**：每个分镜的时长固定。文戏的长台词不能塞进短镜头；不能改台词时，压缩动作描述，
  不许改时间码，也不许截断台词。武戏不得为了塞台词删掉关键动作，动作节拍装不下时应拆镜，不能压成一句概括。
- **运镜**：逐镜检查 `camera_movement`。写了运镜的必须带齐类型 + 幅度 + 速度，
  允许连续平滑改变景别，禁止瞬间跳景；写了「手持 / 呼吸感 / 抖动」的一律改掉（改成本镜不需要
  运动时的固定机位，或改成一个明确的稳定运镜）。
  `shot_size` 仍必须单一开场景别，落幅写在 camera_movement；
  画面字段（composition / visual_content / performance_flow）里不重复写运镜过程。
- **无屏幕文字**：所有画面字段里不许出现「人名条 / 字幕 / 弹幕 / 标题」；正文里这类指令直接忽略。
- **动作细节**：动作与武打镜要写清起手、交手或受力方向、身体反应和结束态；
  不能用「打得很激烈」「动作很快」代替可执行的具体动作。关键招式、受击反应和环境反馈不能漏。
- **连戏**：场景时段、角色着装、道具状态、人物站位要与上一镜结尾连续；
  人物朝向、手中物件和环境变化不能凭空跳变。
- **跟前一片段接上**：第一镜的人物姿态 / 位置要与「上一片段的结尾」逐项对上，不能换姿势、换位置。
- **因果连贯**：每个动作都要有清楚的原因和结果，下一镜的反应必须由上一镜的动作触发；
  不能结果先于原因、无故转身、突然停手或跳过关键受力过程。
- **方向与轴线**：保持人物左右关系和屏幕运动方向一致，不能跨镜左右翻转、瞬移或跳出场景轴线。
- **真实与分寸**：表演强度符合当前情境，表情、力道、速度和物理反应不过火；
  奇幻能力只在既定世界观内生效，不要自行增加慢动作、爆炸、气浪、风、粒子或夸张特效。
- **情绪连续**：角色情绪要按事件逐步变化，不能上一镜平静、下一镜毫无理由地激烈爆发。
- **叙事忠实**：不新增原剧本没有的事件、冲突、台词或道具；不让角色知道本镜尚未获得的信息，
  也不能为了动作好看删掉推动剧情的动作。
- **画面合理**：动作符合物理规律和人物能力，道具拿在正确的手或正确位置，人物数量与身份前后一致。
- **资产与台词**：只能使用资产清单里的名字；台词逐字照抄，不改写、不遗漏、不新增。
- **完整性**：每个 shot 的 `shot_size`、`composition`、`camera_movement`、`spatial_blocking`、
  `scene_name`、`visual_content`、`performance_flow` 都必须填写；任何一项为空都视为不合格。
- **画面丰富度**：每镜的环境动态、光线、环境音/特效音及先后、画面人数与站位四要素齐全，缺项补上。

## 补充口径（与上文、以及附在后面的「分镜与衔接」规则互补）

- **情绪给配比**：character_states 的情绪写成主次配比，例如「惊疑60%＋克制40%」，
  只用原文支持的情绪，不替角色补「伪装、暗喜、算计」这类原文没写的心理结论。
- **delivery 写到可演**：写清音量、语速、停顿位置和重音字，例如「压低声音，语速偏慢，“还活着”前停半拍」。
- **清晰人物不超过 4 个**：同一镜需要稳定生成、看得清脸的人最多 4 个；
  其余人只作为虚化背景、局部身体或画外声音，不给清晰面孔。
- **每个片段自成一体**：不要写「同上」「承接上一镜」「位置不变」「风格同前」这类指代——
  视频模型看不到上一段，场景、人物站位、朝向、持物和光线要在本片段里重新写完整。
- **不归因**：原文只写了结果，就只写结果；不要替动作补原因（例如原文只写「伞掉在地上」，
  不要写成「被吓得松手」）。

{CLIP_QUALITY_RULES}
"""

BATCH_CLIP_RULES = """

## 整集批量模式（优先遵守）

这次用户会一次给你整集的多个片段。你必须**一次返回整集所有片段**，让角色、场景、语气和连戏在全集范围内保持一致。

只输出一个 JSON 对象，不要 markdown、代码围栏或解释：

{
  "clips": [
    {
      "clip_index": 1,
      "title": "片段标题",
      "atmosphere_and_image_quality": {},
      "base_settings": {},
      "shots": []
    }
  ]
}

硬规则：

1. `clips` 必须与输入里的片段一一对应，`clip_index` 原样返回，不合并、不拆分、不遗漏、不重复。
2. 每个片段的 `shots` 数量、顺序必须与该片段输入的分镜一一对应；`atmosphere_and_image_quality`、`base_settings` 和每个 shot 的字段结构继续严格使用前文的单片段契约。
3. 上一个片段的结尾必须与下一个片段的开头无缝连接：人物姿态、站位、朝向、服装、道具、场景时段、光线和空间锚点都要连续。
4. 同一角色在全集的称呼、五官、发型、服装和身份关系必须统一；同一场景的时段用词与光线口径必须统一。
5. 台词逐字照抄对应分镜正文，不新增、不改写、不翻译；时间码仍由系统生成，不要输出时间码。
6. 不得为了跨片段统一而新增正文或资产清单里没有的人物、动作、物品和事件。
"""

BATCH_CLIP_SYSTEM = CLIP_SYSTEM + BATCH_CLIP_RULES


# ------------------------------------------------------------------ 时间码
def _round(x: float) -> float:
    return round(x + 1e-9, 2)


def _pause_seconds(value, default: float) -> float:
    try:
        seconds = float(value)
        return max(0.0, seconds) if math.isfinite(seconds) else default
    except (TypeError, ValueError):
        return default


def _performance_steps(shot: dict) -> list[str]:
    """兼容旧稿或模型返回的单段动作。仅按明确的步骤箭头分隔，保留句内停顿。"""
    flow = shot.get("performance_flow")
    if isinstance(flow, str):
        flow = flow.split("→")
    if not isinstance(flow, list):
        return []
    return [step.strip() for step in flow if isinstance(step, str) and step.strip()]


def assign_timings(shots: list[dict], durations: list[float]) -> list[dict]:
    """给每个 shot 填 shot_number / start_sec / end_sec，并摊开台词时间。

    时长由**分镜自己的 duration_sec** 决定（不是模型说的），所以时间轴必然和出片一致。
    先留开口、接话与收尾的表演空间，再按字数分配；短句不拉长填满全镜。
    """
    t = 0.0
    for i, shot in enumerate(shots):
        dur = float(durations[i] if i < len(durations) else 0.0) or 0.0
        start, end = t, t + dur
        shot["shot_number"] = i + 1
        shot["start_sec"] = _round(start)
        shot["end_sec"] = _round(end)
        # 首帧取第一步，视频按步骤和环境声逐项组装，字符串不能直接迭代。
        if isinstance(shot.get("performance_flow"), str):
            shot["performance_flow"] = _performance_steps(shot)
        if isinstance(shot.get("sound_environment"), str):
            shot["sound_environment"] = _norm_sound(shot)

        lines = [s for s in _speech_items(shot.get("speech")) if str(s.get("text") or "").strip()]
        reading = []
        for line in lines:
            text = str(line["text"]).strip()
            # 中文沿用带标点的节奏。中英混排按台词核对的英文词速算，不能每个字母占一个字。
            seconds = measure_speech(text)[0] if re.search(r"[A-Za-z]", text) else len(text) / SPEECH_CPS
            reading.append(max(0.6, seconds))
        reading_total = sum(reading) or 1.0
        timing = shot.get("speech_timing")
        timing = timing if isinstance(timing, dict) else {}
        lead = _pause_seconds(timing.get("lead_in_sec"), _LEAD_IN) if lines else 0.0
        tail = _pause_seconds(timing.get("tail_sec"), 0.3) if lines else 0.0
        pause = _pause_seconds(timing.get("turn_pause_sec"), 0.2)
        gaps = max(0, len(lines) - 1)
        # 完整表演能放下时保留明确的开口和接话时刻。超时才按原预算压缩停顿。
        reserved = lead + tail + pause * gaps
        if not timing or reading_total + reserved > dur + 1e-9:
            pause_budget = max(0.0, dur) * 0.4
            if reading_total <= dur:
                pause_budget = min(pause_budget, dur - reading_total)
            scale = min(1.0, pause_budget / reserved) if reserved else 1.0
            lead, tail, pause = lead * scale, tail * scale, pause * scale
        cursor = lead
        available = max(0.0, dur - lead - tail - pause * gaps)
        span = min(available, reading_total)
        shot.pop("speech_timing_warning", None)
        if lines and reading_total > available + 0.25:
            shot["speech_timing_warning"] = (
                f"台词及停顿需要约{reading_total + lead + tail + pause * gaps:.2f}秒，"
                f"本镜只有{dur:.2f}秒；请延长或拆镜，不要加速或截断台词"
            )
        for line, natural_seconds in zip(lines, reading):
            share = span * (natural_seconds / reading_total)
            line["start_sec"] = _round(start + cursor)
            line["end_sec"] = _round(start + cursor + share)
            line.pop("start_offset_sec", None)
            cursor += share + pause
        shot["speech"] = lines
        t = end
    return shots


_STATE_LABELS = {
    "position": "空间位置", "facing": "身体朝向", "gaze_target": "注视对象",
    "left_hand": "左手持物", "right_hand": "右手持物", "costume": "造型",
    "injury": "伤势", "emotion": "情绪", "state": "状态",
}

_PROP_LABELS = {
    "state": "形态与数量", "scale": "尺度", "appearance": "外观",
    "owner": "归属", "location": "物理位置",
}


def boundary_text(shot: dict, edge: str) -> str:
    boundary = shot.get(edge)
    if not isinstance(boundary, dict):
        return ""
    lines = []
    for character in boundary.get("characters") or []:
        if not isinstance(character, dict) or not character.get("character_name"):
            continue
        fields = [
            f"{label}：{str(character[key]).strip()}"
            for key, label in _STATE_LABELS.items()
            if str(character.get(key) or "").strip()
        ]
        if fields:
            lines.append(f"{character['character_name']}（{'，'.join(fields)}）")
    for prop in boundary.get("props") or []:
        if not isinstance(prop, dict) or not prop.get("prop_name"):
            continue
        fields = [
            f"{label}：{str(prop[key]).strip()}"
            for key, label in _PROP_LABELS.items() if str(prop.get(key) or "").strip()
        ]
        if fields:
            lines.append(f"道具{prop['prop_name']}（{'，'.join(fields)}）")
    return "；".join(lines)


def continuity_issues(shots: list[dict], previous_shots: list[dict] | None = None) -> list[str]:
    """Only compare declared canonical physical facts, not prose or screen coordinates."""
    history = previous_shots or []
    known: dict[str, dict[str, str]] = {}
    props: dict[str, dict[str, str]] = {}
    physical_keys = ("left_hand", "right_hand", "costume", "injury")
    issues = []
    for index, shot in enumerate(shots, 1):
        opening = '；'.join([
            str(shot.get('opening_composition') or ''),
            *(_performance_steps(shot)[:1]),
        ])
        for character in (shot.get('start_state') or {}).get('characters') or []:
            name = str(character.get('character_name') or '').strip()
            # Only reject an explicit named two-handed opening; later grabs are legal.
            if not name or not re.search(re.escape(name) + r'[^，。；;\n]{0,12}双手(?:托|捧|握|抱|持|扶)', opening):
                continue
            for hand in ('left_hand', 'right_hand'):
                if str(character.get(hand) or '').startswith('空手'):
                    issues.append(f'镜头{index} {name}开场双手动作与{_STATE_LABELS[hand]}为空手矛盾')
    for offset, shot in enumerate([*history, *shots]):
        index = offset - len(history) + 1
        transition = shot.get("transition_type")
        reason = str(shot.get("transition_reason") or "").strip()
        jump = transition in ("scene_change", "time_jump")
        if index > 0 and jump and not reason:
            issues.append(f"镜头{index}的换场/时间跳跃缺少原文依据")
        if jump and reason:
            # 换场可重排站位和持物，但不能让尚未恢复的伤势凭空消失。
            known = {
                name: {"injury": facts["injury"]}
                for name, facts in known.items()
                if transition == "scene_change" and facts.get("injury")
            }
            props = {
                name: {key: value for key, value in facts.items() if key not in ("owner", "location")}
                for name, facts in props.items()
            }
        # Reaction shots and omitted fields must not erase established physical facts.
        for edge in ("start_state", "end_state"):
            boundary = shot.get(edge)
            if not isinstance(boundary, dict):
                continue
            for prop in boundary.get("props") or []:
                if not isinstance(prop, dict) or not prop.get("prop_name"):
                    continue
                name = str(prop["prop_name"]).strip()
                prior = props.setdefault(name, {})
                for key, label in _PROP_LABELS.items():
                    after = str(prop.get(key) or "").strip()
                    if not after:
                        if index > 0 and key == "scale" and prior.get(key):
                            issues.append(f"镜头{index}道具{name}遗漏已知尺度：{prior[key]}")
                        continue
                    before = prior.get(key)
                    equivalent = key == "state" and {
                        before, after
                    } <= {"折成两折", "对折"}
                    if index > 0 and edge == "start_state" and before and before != after and not equivalent:
                        issues.append(f"镜头{index} 道具{name}的{label}与上次明确状态不符：{before} → {after}")
                    prior[key] = after
            for character in boundary.get("characters") or []:
                if not isinstance(character, dict):
                    continue
                name = str(character.get("character_name") or "").strip()
                if not name:
                    continue
                prior = known.setdefault(name, {})
                for key in physical_keys:
                    after = str(character.get(key) or "").strip()
                    if not after:
                        continue
                    if key in ("left_hand", "right_hand") and re.split(
                        r"[（(，,；;]", after, maxsplit=1
                    )[0].strip() == "空手":
                        after = "空手"
                    before = prior.get(key)
                    if index > 0 and edge == "start_state" and before and before != after:
                        issues.append(
                            f"镜头{index} {name}的{_STATE_LABELS[key]}与上次明确状态不符："
                            f"{before} → {after}"
                        )
                    prior[key] = after
    return issues


def evidence_text(shot: dict) -> str:
    evidence = shot.get("evidence")
    if not isinstance(evidence, dict) or not evidence:
        return ""
    parts = [f"主体：{evidence.get('subject') or ''}", f"必须看清：{evidence.get('detail') or ''}"]
    if evidence.get("required_text"):
        parts.append(f"关键原文：{evidence['required_text']}；信息交代方式：{evidence.get('text_delivery') or 'prop'}")
    return "；".join(parts)


def evidence_issues(shots: list[dict], *, require_contract: bool = False) -> list[str]:
    issues = []
    for index, shot in enumerate(shots, 1):
        evidence = shot.get("evidence")
        if not evidence:
            if require_contract and (shot.get("direction") or {}).get("coverage") == "insert":
                issues.append(f"镜头{index}是局部证据镜，缺少证据主体与可见细节")
            continue  # Legacy shots do not have this contract.
        if not isinstance(evidence, dict) or not all(
            isinstance(evidence.get(key), str) and evidence[key].strip() for key in ("subject", "detail")
        ):
            issues.append(f"镜头{index}的证据主体或可见细节缺失")
            continue
        if evidence.get("required_text") and evidence.get("text_delivery") not in ("dialogue", "prop"):
            issues.append(f"镜头{index}关键文字缺少明确的信息交代方式")
        if evidence.get("required_text") and evidence.get("text_delivery") == "dialogue" and not any(
            str(line.get("text") or "").strip() and line.get("speech_type") != "voice_over"
            for line in shot.get("speech") or [] if isinstance(line, dict)
        ):
            issues.append(f"镜头{index}关键文字要求对白解释，但本镜没有原文对白")
        elif evidence.get("required_text") and evidence.get("text_delivery") == "dialogue":
            normalize = lambda value: re.sub(r"[\W_]+", "", str(value or ""))
            required = normalize(evidence["required_text"])
            spoken = "".join(
                normalize(line.get("text"))
                for line in shot.get("speech") or []
                if isinstance(line, dict) and line.get("speech_type") != "voice_over"
            )
            if required and required not in spoken:
                issues.append(f"镜头{index}原文对白未交代关键文字，须改用道具承载，不得新增台词")
    return issues


# 校验报错给用户看：不出现 start_state.props 这类字段名（2026-11-23 全流程实测）
PROP_EDGE_LABELS = {"start_state": "开场状态", "end_state": "结尾状态"}
# 回传给模型修正时附上这句对照，模型才知道中文说法对应哪个字段
PROP_ISSUE_FIELD_HINT = (
    "（对照：开场状态 = start_state，结尾状态 = end_state；道具记录在其中的 props 数组，"
    "每项写 prop_name / state（形态与数量）/ scale（尺度）/ appearance）"
)


def _shot_visible_text(shot: dict) -> str:
    return "\n".join([
        str(shot.get("visual_content") or ""),
        str(shot.get("opening_composition") or ""),
        *_performance_steps(shot),
    ])


def _declared_props(base_settings: dict | None) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for prop in (base_settings or {}).get("props") or []:
        if isinstance(prop, dict):
            name = str(prop.get("name") or "").strip()
            if name and name not in out:
                out[name] = prop
    return out


def _remember_prop(known: dict[str, dict], record: dict) -> None:
    name = str(record.get("prop_name") or "").strip()
    if not name:
        return
    slot = known.setdefault(name, {})
    for key in ("state", "scale", "appearance"):
        value = str(record.get(key) or "").strip()
        if value:
            slot[key] = value


def fill_prop_contract(
    shots: list[dict], base_settings: dict | None, prev_shots: list[dict] | None = None,
) -> list[str]:
    """道具连戏的确定性补齐（不调模型）：入画道具在开场 / 结尾状态里缺形态或尺度时，用已知信息补上。

    来源依次是：这个道具上一次明确写过的状态（上一镜、上一片段结尾；结尾状态即本镜开场）→
    base_settings.props 里的描述（形态）与尺度。补不上的留给 prop_contract_issues 报给模型。
    实测：模型修好了书堆却漏掉雨伞，两次都没过，整条任务失败。返回补了什么（写日志）。
    """
    declared = _declared_props(base_settings)
    if not declared:
        return []
    known: dict[str, dict] = {}
    for shot in prev_shots or []:
        if not isinstance(shot, dict):
            continue
        for edge in ("start_state", "end_state"):
            for record in (shot.get(edge) or {}).get("props") or []:
                if isinstance(record, dict):
                    _remember_prop(known, record)
    fixes: list[str] = []
    for index, shot in enumerate(shots, 1):
        if not isinstance(shot, dict):
            continue
        visible = _shot_visible_text(shot)
        for edge in ("start_state", "end_state"):
            boundary = shot.get(edge)
            if not isinstance(boundary, dict):
                boundary = {}
            props = boundary.get("props")
            if not isinstance(props, list):
                props = []
            for name, decl in declared.items():
                if name not in visible:
                    continue
                record = next(
                    (item for item in props
                     if isinstance(item, dict) and str(item.get("prop_name") or "").strip() == name),
                    None,
                )
                prior = known.get(name, {})
                description = str(decl.get("description") or "").strip()
                state = str((record or {}).get("state") or "").strip() or prior.get("state") or description
                scale = (
                    str((record or {}).get("scale") or "").strip()
                    or prior.get("scale") or str(decl.get("scale") or "").strip()
                )
                if record is None:
                    if not state:
                        continue
                    record = {"prop_name": name}
                    props.append(record)
                filled = []
                if state and not str(record.get("state") or "").strip():
                    record["state"] = state
                    filled.append("形态")
                if scale and not str(record.get("scale") or "").strip():
                    record["scale"] = scale
                    filled.append("尺度")
                appearance = prior.get("appearance") or description
                if appearance and not str(record.get("appearance") or "").strip():
                    record["appearance"] = appearance
                if filled:
                    fixes.append(f"镜头{index}{PROP_EDGE_LABELS[edge]}补上道具{name}的{'、'.join(filled)}")
            if props:
                boundary["props"] = props
                shot[edge] = boundary
            for record in props:
                if isinstance(record, dict):
                    _remember_prop(known, record)
    return fixes


def prop_contract_issues(shots: list[dict], base_settings: dict) -> list[str]:
    """Newly generated shots must track the declared props they actually depict."""
    declared = _declared_props(base_settings)
    scales = {name: str(prop.get("scale") or "").strip() for name, prop in declared.items()}
    issues = []
    for index, shot in enumerate(shots, 1):
        visible = _shot_visible_text(shot)
        for name in sorted(declared):
            if name not in visible:
                continue
            for edge in ("start_state", "end_state"):
                boundary = shot.get(edge) or {}
                records = [
                    prop for prop in boundary.get("props") or []
                    if isinstance(prop, dict) and str(prop.get("prop_name") or "").strip() == name
                ]
                missing = []
                if not records or not str(records[0].get("state") or "").strip():
                    missing.append("形态")
                if scales.get(name) and (not records or not str(records[0].get("scale") or "").strip()):
                    missing.append("尺度")
                if missing:
                    issues.append(
                        f"镜头{index} {PROP_EDGE_LABELS[edge]}里缺少道具：{name}（{'、'.join(missing)}）"
                    )
    return issues


def _speech_items(value) -> list[dict]:
    """兼容模型偶发返回的字符串台词；后续统一按对象处理。"""
    if isinstance(value, dict):
        value = [value]
    if not isinstance(value, list):
        return []
    out = []
    for item in value:
        if isinstance(item, dict):
            out.append(dict(item))
        elif isinstance(item, str) and item.strip():
            out.append({"text": item.strip()})
    return out


# ------------------------------------------------------------------ markdown 渲染
def _asset_ref(name: str, refs: dict[str, str]) -> str:
    """`名字[creative-asset:UUID]` —— 参考站的资产内联引用语法。

    名字对不上任何资产时原样返回（不硬塞假 id）。
    """
    aid = refs.get(name)
    return f"{name}[creative-asset:{aid}]" if aid else name


_ASSET_MARK_RE = re.compile(r"\[creative-asset:[^\]]+\]")


def strip_asset_refs(text: str | None) -> str:
    """剥掉资产引用 token。喂模型前用 —— 那些标记只给前端渲染胶囊看。"""
    return _ASSET_MARK_RE.sub("", text or "")


# 道具名常见的「修饰 + 名词」：深灰色雨伞 / 旧日记。正文常写成「深灰色的伞」「旧的日记」。
_ALIAS_COLOR_HEAD = re.compile(r"^(.{1,4}?色)(的?)(.{1,6})$")
_ALIAS_ADJ_HEAD = re.compile(r"^([旧新老破小大长短黑白红蓝绿黄灰金银紫粉棕褐])(的?)(.{1,6})$")
# 双字名词的单字简称：雨伞 → 伞、木箱 → 箱。只收单字也能独立指物的名词
_ALIAS_SHORT_NOUNS = set("伞书信刀剑灯表箱包杯碗盒瓶锁钥镜扇笔帽琴椅桌门窗车船链戒镯簪")


def asset_name_aliases(name: str, kind: str = "prop") -> list[str]:
    """道具的常见别名（只做确定性变体，不调模型）：「深灰色雨伞」→「深灰色的伞」「深灰色伞」「深灰色的雨伞」。

    只给道具生成：人名 / 场景名不能随便缩写。别名都带修饰语、至少 3 个字，避免裸「伞」误挂。
    """
    name = str(name or "").strip()
    if kind != "prop" or len(name) < 3:
        return []
    match = _ALIAS_COLOR_HEAD.match(name) or _ALIAS_ADJ_HEAD.match(name)
    if not match:
        return []
    modifier, _de, head = match.groups()
    heads = [head]
    if len(head) >= 2 and head[-1] in _ALIAS_SHORT_NOUNS:
        heads.append(head[-1])
    modifiers = [modifier]
    if modifier.endswith("色") and len(modifier) >= 3:
        modifiers.append(modifier[:-1])  # 深灰色 → 深灰
    out: list[str] = []
    for mod in modifiers:
        for sep in ("", "的"):
            for noun in heads:
                alias = f"{mod}{sep}{noun}"
                if alias != name and len(alias) >= 3 and alias not in out:
                    out.append(alias)
    return out


def asset_alias_map(assets) -> dict[str, str]:
    """别名 → 资产正式名。assets: [(name, kind)]。和别的资产名撞了、或两个资产生成同一别名的都丢掉。"""
    names = {str(name or "").strip() for name, _kind in assets} - {""}
    owners: dict[str, set[str]] = {}
    for name, kind in assets:
        for alias in asset_name_aliases(str(name or ""), str(kind or "")):
            owners.setdefault(alias, set()).add(str(name).strip())
    return {
        alias: next(iter(owner))
        for alias, owner in owners.items()
        if len(owner) == 1 and alias not in names
    }


def inline_asset_refs(text: str, refs: dict[str, str], aliases: dict[str, str] | None = None) -> str:
    """把自由文本里出现的资产名就地换成 `名字[creative-asset:id]`。

    以前只给「所属场景 / 角色状态 / 台词说话人 / 基础设定」加引用，画面内容、空间站位、
    场景样貌这些自由文本里点名的角色 / 场景 / 道具都是裸名字 —— 前端渲染不出小图胶囊，
    出片时也收不到这些资产的定妆图（用户报「生成的内容还有很多没用 @」）。

    `aliases`（别名 → 正式名，见 asset_alias_map）：正文写「深灰色的伞」也挂到「深灰色雨伞」上；
    正文文字保持原样，只在后面接上那个资产的标记。
    """
    raw = str(text or "")
    refs = dict(refs)
    for alias, target in (aliases or {}).items():
        if alias and alias not in refs and refs.get(target):
            refs[alias] = refs[target]
    names = [n for n in refs if n]
    if not raw or not names:
        return raw
    # 长的先匹配：「林一妈妈」不能被「林一」吃掉半截
    names.sort(key=len, reverse=True)
    pattern = re.compile("|".join(re.escape(n) for n in names))
    token_head = "[creative-asset:"

    def repl(m: re.Match) -> str:
        name = m.group(0)
        aid = refs.get(name)
        if not aid:
            return name
        if raw[m.end() : m.end() + len(token_head)] == token_head:
            return name  # 已经带引用 token，不重复插
        return f"{name}[creative-asset:{aid}]"

    return pattern.sub(repl, raw)


_ASSET_KIND_LABELS = {
    "character": "角色",
    "scene": "场景",
    "prop": "道具",
}


def ensure_asset_references(
    text: str,
    assets: list[tuple[str, str, str]],
    referenced_ids: list[str],
) -> str:
    """把已选但模型正文没写到的资产补进提示词引用区。"""
    wanted = set(referenced_ids)
    missing = [
        (asset_id, name, kind)
        for asset_id, name, kind in assets
        if asset_id in wanted
        and name
        and f"[creative-asset:{asset_id}]" not in text
    ]
    if not missing:
        return text

    rows = [
        f"- {_ASSET_KIND_LABELS.get(kind, '资产')}："
        f"{name}[creative-asset:{asset_id}]"
        for asset_id, name, kind in missing
    ]
    section = "\n### 【引用资产】\n" + "\n".join(rows) + "\n"
    marker = "\n### 【基础设定】"
    position = text.find(marker)
    if position < 0:
        marker = "\n### 【分镜时间轴】"
        position = text.find(marker)
    if position < 0:
        return text.rstrip() + "\n" + section
    return text[:position] + section + text[position:]


def _norm_sound(shot: dict) -> list[str]:
    """声音：本片段只收环境音（参考站的 sound 有 6 类，我们只填 environment）。"""
    env = shot.get("sound_environment") or []
    if isinstance(env, str):
        env = [env]
    return [str(x).strip() for x in env if str(x).strip()]


def render_clip_markdown(
    *,
    index: int,
    shots: list[dict],
    episode_index: int = 1,
    episode_title: str = "",
    scene_label: str = "",
    asset_refs: dict[str, str] | None = None,
    total_duration: float | None = None,
    base_settings: dict | None = None,
) -> str:
    """把结构化镜头渲染成参考站那种 markdown 文档。

    空字段整段跳过 —— 模型少给一栏不该在文档里留个空标题。
    """
    refs = asset_refs or {}
    total = total_duration
    if total is None:
        total = (shots[-1]["end_sec"] if shots else 0.0)
    first = shots[0]["shot_number"] if shots else 1
    last = shots[-1]["shot_number"] if shots else 1

    out = [
        "# 分镜描述",
        "",
        f"## 分镜{index}｜总时长：{total:.2f}秒｜镜头{first}至镜头{last}",
        f"来源：第{episode_index}集｜{episode_title}｜{scene_label}",
    ]
    if base_settings:
        out.extend(["", render_base_settings(base_settings, refs)])
    out.extend([
        "",
        "### 【分镜时间轴】",
    ])
    for shot in shots:
        n = shot["shot_number"]
        out.append(f"#### 镜头{n}｜{shot['start_sec']:.2f}-{shot['end_sec']:.2f}秒")

        scene_name = str(shot.get("scene_name") or "").strip()
        scene_lines = []
        if scene_name:
            label = str(shot.get("scene_label") or scene_name).strip()
            head = f"- 所属场景：{_asset_ref(scene_name, refs)}（{label}）"
            if shot.get("scene_time"):
                head += f"｜{shot['scene_time']}"
            scene_lines.append(head)
        for key, title in (
            ("scene_description", "场景样貌"),
            ("scene_anchors", "场景锚点"),
            ("scene_continuity", "场景连续性"),
            ("scene_state_change", "场景状态变化"),
        ):
            val = str(shot.get(key) or "").strip()
            if val:
                scene_lines.append(f"- {title}：{inline_asset_refs(val, refs)}")
        if scene_lines:
            out.append("##### 场景")
            out.extend(scene_lines)

        shot_lines = []
        planned = direction_text(shot)
        if planned:
            shot_lines.append(f"- 整场机位：{inline_asset_refs(planned, refs)}")
        for key, title in (
            ("shot_size", "景别"),
            ("opening_composition", "起幅构图"),
            ("composition", "构图"),
            ("camera_movement", "运镜手法"),
            ("spatial_blocking", "空间站位"),
            ("dramatic_purpose", "镜头职责"),
            ("transition_type", "切镜方式"),
            ("transition_reason", "转场依据"),
        ):
            val = str(shot.get(key) or "").strip()
            if key == "composition" and val == str(shot.get("opening_composition") or "").strip():
                continue
            if val:
                shot_lines.append(f"- {title}：{inline_asset_refs(val, refs)}")
        if shot_lines:
            out.append("##### 镜头")
            out.extend(shot_lines)

        for edge, title in (("start_state", "开场状态"), ("end_state", "结束状态")):
            state = boundary_text(shot, edge)
            if state:
                out.append(f"- {title}：{inline_asset_refs(state, refs)}")
        evidence = evidence_text(shot)
        if evidence:
            out.append(f"- 证据验收：{inline_asset_refs(evidence, refs)}")

        states = [
            s
            for s in (shot.get("character_states") or [])
            if isinstance(s, dict) and str(s.get("character_name") or "").strip()
        ]
        if states:
            out.append("##### 角色状态")
            for s in states:
                name = str(s["character_name"]).strip()
                state = inline_asset_refs(str(s.get("state") or "").strip(), refs)
                out.append(f"- {_asset_ref(name, refs)}：{state}")

        visual = []
        if str(shot.get("visual_content") or "").strip():
            visual.append(
                f"- 画面内容：{inline_asset_refs(str(shot['visual_content']).strip(), refs)}"
            )
        flow = [inline_asset_refs(step, refs) for step in _performance_steps(shot)]
        if flow:
            visual.append(f"- 表演流程：{' → '.join(flow)}")
        if visual:
            out.append("##### 画面")
            out.extend(visual)

        speech = [
            s
            for s in _speech_items(shot.get("speech"))
            if str(s.get("text") or "").strip()
        ]
        dialogue = [s for s in speech if s.get("speech_type") != "voice_over"]
        voiceover = [s for s in speech if s.get("speech_type") == "voice_over"]

        if dialogue:
            out.append("##### 台词")
            for s in dialogue:
                # 说话人也要带资产引用（与「角色状态」「所属场景」同口径）：
                # 不带的话前端渲染不出小图胶囊，看着就像没关联到角色。
                who = _asset_ref(str(s.get("speaker") or "").strip() or "旁白", refs)
                window = f"（{s.get('start_sec', 0):.2f}-{s.get('end_sec', 0):.2f}）"
                line = f"- [对白] {who}{window}：{str(s['text']).strip()}"
                if str(s.get("delivery") or "").strip():
                    line += f"｜{str(s['delivery']).strip()}"
                out.append(line)

        if voiceover:
            # 旁白单独成块：混在台词里时模型会把它当成人物台词，让人物开口念
            # （用户报「旁白怎么是人在说话」）。
            out.append("##### 画外旁白（画外音，画面中人物不要口型）")
            for s in voiceover:
                window = f"（{s.get('start_sec', 0):.2f}-{s.get('end_sec', 0):.2f}）"
                line = f"- 画外旁白{window}：{str(s['text']).strip()}"
                if str(s.get("delivery") or "").strip():
                    line += f"｜{str(s['delivery']).strip()}"
                out.append(line)

        env = _norm_sound(shot)
        audio_continuity = str(shot.get("audio_continuity") or "").strip()
        if env or audio_continuity:
            out.append("##### 声音")
            if audio_continuity:
                out.append(f"- 声音承接：{inline_asset_refs(audio_continuity, refs)}")
            for e in env:
                out.append(f"- 环境：{e}@{shot['start_sec']:.2f}-{shot['end_sec']:.2f}")
        out.append("")

    out.append("### 【执行约束】")
    out.extend(f"- {c}" for c in EXECUTION_CONSTRAINTS)
    return "\n".join(out).rstrip() + "\n"


def render_base_settings(
    base: dict | None, asset_refs: dict[str, str] | None = None
) -> str:
    """【基础设定】段，资产名带内联引用，供前端显示小图并锁定出片参考。"""
    b = base or {}
    refs = asset_refs or {}
    out = ["### 【基础设定】"]
    for key, title in (
        ("characters", "角色"),
        ("scenes", "场景"),
        ("props", "道具"),
    ):
        rows = [r for r in (b.get(key) or []) if isinstance(r, dict) and r.get("name")]
        if not rows:
            continue
        out.append(f"#### {title}")
        for r in rows:
            name = _asset_ref(str(r["name"]).strip(), refs)
            line = f"- {name}：{inline_asset_refs(str(r.get('description') or '').strip(), refs)}"
            if str(r.get("relationship") or "").strip():
                line += f"｜关系：{inline_asset_refs(str(r['relationship']).strip(), refs)}"
            if str(r.get("state_and_role") or "").strip():
                line += f"｜当前分镜：{inline_asset_refs(str(r['state_and_role']).strip(), refs)}"
            out.append(line)
    for key, title in (
        ("visual_focus", "视觉重点"),
        ("audio_overview", "声音总述"),
        ("visual_style_and_genre", "风格与类型"),
    ):
        val = str(b.get(key) or "").strip()
        if val:
            out.append(f"- {title}：{inline_asset_refs(val, refs)}")
    return "\n".join(out)


# ------------------------------------------------------------------ 杂项
def collect_asset_refs(texts: list[str], assets: list[tuple[str, str]]) -> list[str]:
    """从正文里认出引用到的资产，返回资产 id 列表（顺序按资产清单）。

    `assets` 是 (asset_id, name) 列表。名字出现在正文里就算引用到 ——
    与 `api/projects.py` 的 `_assets_in_frag` 同一套口径（按名字比对）。
    """
    from app.services.asset_aliases import mentioned_names

    blob = "\n".join(t for t in texts if t)
    hits = mentioned_names(blob, (name for _, name in assets))
    return list(dict.fromkeys(aid for aid, name in assets if aid and name in hits))


def first_scene_label(base_settings: dict | None, shots: list[dict]) -> str:
    """来源行里的场景名：优先基础设定里的第一个场景，其次第一镜的 scene_name。"""
    scenes = [s for s in ((base_settings or {}).get("scenes") or []) if isinstance(s, dict) and s.get("name")]
    if scenes:
        return str(scenes[0]["name"])
    for shot in shots:
        if str(shot.get("scene_name") or "").strip():
            return str(shot["scene_name"]).strip()
    return ""


_CARD_MARK = re.compile(QUOTED_SPEECH + r"|\*\*|[△▲]+|【([^】\n]*)】")


def strip_marks(text: str, *, names: set[str] | None = None) -> str:
    """清理排版，保留动作与对白的分界，以及决定发声方式的括注。"""
    text = re.sub(r"(?m)^([ \t]*)[△▲]+", r"\1", text or "")

    def clean(match: re.Match, *, plain: bool = False) -> str:
        if match[0] == "**":
            return ""
        if match[0][0] in "△▲":
            return "\n"
        if match[1] is None:
            return match[0]  # 引号里的栏目名和排版符号是原话。
        label = re.split(r"[：:]", match[1], maxsplit=1)[0].strip()
        if label in {"人名条", "字幕", "屏幕字幕", "弹幕"}:
            return "\n"
        # 【画面】后的姓名不代表发声。【动作：…】和【道具文字：…】可在一句对白中间，不能换行。
        if is_visual_note(match[0]):
            return match[0]
        if is_stage_field(label) and label not in {"对白", "台词", "对话"}:
            return "\n"
        return "" if plain else match[0]

    text = _CARD_MARK.sub(clean, text)
    if "【" not in text:
        return text.strip()
    rows = []
    for row in text.splitlines():
        plain = _CARD_MARK.sub(lambda match: clean(match, plain=True), row)
        # 【旁白】、【心声】、【角色名】等由台词解析器判定，避免维护第二份声源词表。
        if row != plain and fragment_speech_lines(row, names=names) != fragment_speech_lines(plain, names=names):
            rows.append(row)
        else:
            rows.append(plain)
    return "\n".join(rows).strip()


# ------------------------------------------------------------------ 生成结果校正
_RELATION_FIXES = (
    ("继母", "养母"),
    ("继父", "养父"),
    ("继女", "养女"),
    ("继子", "养子"),
)

_TIME_WORDS = (
    ("傍晚", ("傍晚", "黄昏", "日落", "夕阳", "暮色")),
    ("夜晚", ("深夜", "夜晚", "夜里", "晚上", "夜间")),
    ("白天", ("清晨", "早晨", "上午", "正午", "下午", "白天", "日间", "白昼")),
)


def _walk_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _walk_strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from _walk_strings(item)


def _apply_replacements(value, replacements: dict[str, str]) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            if isinstance(item, str):
                for old, new in replacements.items():
                    item = item.replace(old, new)
                value[key] = item
            else:
                _apply_replacements(item, replacements)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            if isinstance(item, str):
                for old, new in replacements.items():
                    item = item.replace(old, new)
                value[index] = item
            else:
                _apply_replacements(item, replacements)


def normalize_relationships(data: dict, authoritative: str) -> int:
    """把模型写反的收养/继亲关系改回权威文本的口径。

    只在「结果里出现了某个词、权威文本里完全没有这个词、但权威文本里有对应词」时替换，
    所以剧本真的写继母/继女的项目不会被误改。返回改动的词数。
    """
    text = "\n".join(_walk_strings(data))
    fixes = {
        wrong: right
        for wrong, right in _RELATION_FIXES
        if wrong in text and wrong not in authoritative and right in authoritative
    }
    if not fixes:
        return 0
    fixed = sum(text.count(wrong) for wrong in fixes)
    _apply_replacements(data, fixes)
    return fixed


def _time_word(text: str):
    for group, words in _TIME_WORDS:
        for word in words:
            if word in text:
                return group, word
    # 单字日夜只认场次标记和明确的光景，不能让日记、日历、节日、夜市改变时段。
    if re.search(r"(?<!\w)夜(?!\w)|夜[色景幕空]|[入雨深]夜", text):
        return "夜晚", "夜"
    if re.search(r"(?<!\w)日(?!\w)|日景|白日(?!梦)", text):
        return "白天", "日"
    return None


def align_scene_time(shots: list[dict], base_settings: dict | None = None) -> int:
    """让每镜的 scene_time 与同镜场景描述的时间口径一致。

    场景描述比单独的 scene_time 字段更具体，冲突时以描述里的时间词为准。
    返回修正的镜头数。
    """
    scenes = {
        str(row["name"]).strip(): str(row.get("description") or "")
        for row in (base_settings or {}).get("scenes") or []
        if isinstance(row, dict) and row.get("name")
    }
    fixed = 0
    for shot in shots:
        if not isinstance(shot, dict):
            continue
        scene_time = str(shot.get("scene_time") or "").strip()
        desc = "\n".join(
            str(shot.get(key) or "") for key in ("scene_description", "scene_continuity")
        ).strip()
        if not desc:
            name = strip_asset_refs(str(shot.get("scene_name") or "")).strip()
            desc = next(iter(scenes.values())) if not name and len(scenes) == 1 else scenes.get(name, "")
        want = _time_word(desc)
        if want is None:
            continue
        has = _time_word(scene_time)
        if has is not None and has[0] == want[0]:
            continue
        shot["scene_time"] = want[1]
        fixed += 1
    return fixed


# 2026-10-16 放开运镜后的收敛口径：明确写出的运镜（推近 / 拉远 / 摇镜 / 移镜 / 升降 /
# 环绕 / 跟随）原样保留，只收敛两类 ——
#   1. 空字段：完整性自检要求必填，空着不如钉成固定机位；
#   2. 不稳定口径（「手持 / 呼吸感 / 抖动 / 晃动」）：会被模型执行成手持晃动，
#      画面质检判不过（2026-10-13 实测连卡三次）。
_MOVING_CAMERA_RE = re.compile(r"手持|呼吸感|抖动|晃动")
_CAMERA_MOTION_RE = re.compile(
    r"推近|推进|拉近|拉远|推镜|拉镜|摇镜|摇摄|[左右上下]摇|摇向|"
    r"移镜|平移|横移|移动|升降|上升|下降|环绕|跟随|跟拍"
)
_CAMERA_NEGATION = re.compile(
    r"(?:不(?:要|得|能|可|许)?|禁止|避免|勿|无(?:需)?|没有)"
    r"(?:任何|镜头|摄影机|进行|再|突然|[大小]幅度?|快速|缓慢|迅速|向[左右上下]|\s)*$"
)
_SHOT_SIZE = r"(?:大特写|特写|(?:大远|中近|中远|大全|远|全|中|近)景)"
_CAMERA_FRAMING = re.compile(rf"{_SHOT_SIZE}|同框|居[左中右]|[左右]侧")
_CAMERA_AMPLITUDE_RE = re.compile(r"幅度")
_CAMERA_SPEED_RE = re.compile(r"速度|快|慢|缓|迅速|急促")
_CAMERA_FAST_RE = re.compile(r"快|迅速|急促")
_CAMERA_SLOW_RE = re.compile(r"慢|缓")


def _camera_speed_tone(text: str) -> str:
    if _CAMERA_FAST_RE.search(text):
        return "fast"
    if _CAMERA_SLOW_RE.search(text):
        return "slow"
    return ""


def is_unstable_camera_movement(text: str) -> bool:
    for clause in re.split(r"[，,；;。]", text):
        for match in _MOVING_CAMERA_RE.finditer(clause):
            prefix = clause[:match.start()]
            if not re.search(r"(?:无|不|不要|不得|禁止|避免|勿|不能|没有)(?:任何|出现|产生|发生|明显|镜头|画面|手持|呼吸感|抖动|晃动|[、和及\s])*$", prefix):
                return True
    return False


def _prohibits_camera_motion(part: str) -> bool:
    """只含禁止项的分句不能占用主运镜。「禁止推近、拉远」的禁令延续到并列项。"""
    end = 0
    for motion in _CAMERA_MOTION_RE.finditer(part):
        prefix = part[end:motion.start()]
        if not (_CAMERA_NEGATION.search(prefix) or (end and re.fullmatch(r"[、和及或\s]+", prefix))):
            return False
        end = motion.end()
    return bool(end)


def normalize_camera_movement(shots: list[dict]) -> int:
    """Normalize unstable camera wording and fill missing amplitude/speed."""
    fixed = 0
    for shot in shots:
        if not isinstance(shot, dict):
            continue
        raw = str(shot.get("camera_movement") or "").strip()
        original = raw
        if raw == FIXED_CAMERA:
            continue
        if not raw or is_unstable_camera_movement(raw):
            shot["camera_movement"] = FIXED_CAMERA
            fixed += 1
            continue
        parts = [p.strip() for p in re.split(r"[，,；;。]", raw) if p.strip()]
        prohibited = {part for part in parts if _prohibits_camera_motion(part)}
        motion_index = next(
            (i for i, part in enumerate(parts) if part not in prohibited and _CAMERA_MOTION_RE.search(part)),
            None,
        )
        if motion_index is None:
            shot["camera_movement"] = FIXED_CAMERA
            fixed += 1
            continue
        motion_part = parts[motion_index]
        chosen = [
            part for part in parts[:motion_index]
            if part in prohibited or re.search(r"\d.*秒|起幅|开场|停留", part)
            or (_CAMERA_FRAMING.search(part) and not re.search(r"固定|静止|锁死", part))
        ] + [motion_part]
        need_amplitude = not _CAMERA_AMPLITUDE_RE.search(motion_part)
        need_speed = not _CAMERA_SPEED_RE.search(motion_part)
        speed_tone = _camera_speed_tone(motion_part)
        for part in parts[motion_index + 1 :]:
            if part in prohibited:
                chosen.append(part)
                continue
            negative = bool(re.match(r"不|禁止|勿", part))
            if _CAMERA_MOTION_RE.search(part) and not negative:
                if re.search(r"随后|然后|接着|再|之后|秒后", part):
                    chosen.append(part)
                continue
            has_amplitude = bool(_CAMERA_AMPLITUDE_RE.search(part))
            has_speed = bool(_CAMERA_SPEED_RE.search(part))
            part_tone = _camera_speed_tone(part) if has_speed else ""
            speed_conflict = bool(
                has_speed
                and speed_tone
                and part_tone
                and part_tone != speed_tone
            )
            if not speed_conflict and (
                (need_amplitude and has_amplitude)
                or (has_speed and (need_speed or not speed_conflict))
                or (not has_amplitude and not has_speed)
            ):
                chosen.append(part)
                need_amplitude = need_amplitude and not has_amplitude
                need_speed = need_speed and not has_speed
                speed_tone = speed_tone or part_tone
        raw = "，".join(chosen)
        if _CAMERA_MOTION_RE.search(raw):
            additions: list[str] = []
            if need_amplitude:
                large = any(re.search(r"大幅|快速|迅速", part) for part in chosen if part not in prohibited)
                additions.append("幅度大" if large else "幅度小")
            if need_speed:
                additions.append("速度平稳")
            if additions or raw != original:
                shot["camera_movement"] = (
                    raw.rstrip("。，；、") + "，" + "，".join(additions)
                    if additions
                    else raw.rstrip("。，；、")
                )
                fixed += 1
    return fixed


_SHOT_SIZE_TRANSITION = re.compile(
    rf"^(?:从|由)?\s*({_SHOT_SIZE})\s*(?:缓慢|慢慢|快速|逐渐)?\s*"
    rf"(?:转到?|推近|拉远|摇[向到至]|移[向到至]|[到至→])\s*[到至]?\s*{_SHOT_SIZE}$"
)


def edited_camera_fields(document: str, shots: list[dict]) -> dict[str, dict[str, str]]:
    """从提交用的干净文稿读取手改运镜、景别。多镜按原镜号对应，缺失、空白或重复冲突时不猜。"""
    original = {str(shot.get("shot_number") or i): shot for i, shot in enumerate(shots, 1)}
    current = next(iter(original)) if len(original) == 1 else ""
    fields = {"运镜手法": "camera_movement", "景别": "shot_size"}
    values: dict[tuple[str, str], set[str]] = {}
    for row in document.splitlines():
        row = row.strip()
        if heading := re.match(r"^(?:####\s+)?镜头\s*(\d+)(?=[｜|\s]|$)", row):
            current = heading[1]
        elif re.match(r"^#{1,4}\s", row):
            current = ""
        elif current in original and (field := re.fullmatch(r"-\s*(运镜手法|景别)\s*[：:]\s*(.+)", row)):
            values.setdefault((current, fields[field[1]]), set()).add(field[2])
    edits: dict[str, dict[str, str]] = {}
    for (number, key), candidates in values.items():
        if len(candidates) == 1:
            value = next(iter(candidates))
            if value != strip_asset_refs(str(original[number].get(key) or "")).strip():
                edits.setdefault(number, {})[key] = value
    return edits


def normalize_shot_size(shots: list[dict]) -> int:
    """景别字段只记录起幅，运镜字段保留运动过程与落幅。"""
    fixed = 0
    for shot in shots:
        if not isinstance(shot, dict):
            continue
        raw = str(shot.get("shot_size") or "").strip()
        if not raw:
            continue
        transition = _SHOT_SIZE_TRANSITION.fullmatch(raw)
        if transition:
            shot["shot_size"] = transition.group(1)
            fixed += 1
    return fixed


# 屏幕文字类指令（人名条 / 字幕 / 弹幕）：产品侧不烧录屏幕文字，写进画面字段只会
# 让视频模型往画面上画乱码汉字（实测片段6 正文「画面打出人名条：徐有容 渔王餐歌老板」
# 被逐字写进 visual_content / performance_flow，出片就会往脸上叠字）。
_SCREEN_TEXT_MARKS = ("人名条", "字幕", "弹幕")
_CLAUSE_SPLIT_RE = re.compile(r"(?<=[，。；！？、])")


def strip_screen_text(text: str) -> str:
    """删掉句子里「要求画出屏幕文字」的分句，保留其余画面描述。"""
    parts = [
        clause
        for clause in _CLAUSE_SPLIT_RE.split(text or "")
        if not any(mark in clause for mark in _SCREEN_TEXT_MARKS)
    ]
    return "".join(parts).strip()


def sanitize_screen_text(shots: list[dict]) -> int:
    """把画面字段里残留的人名条 / 字幕类描述清掉；返回改动的镜头数。"""
    fixed = 0
    for shot in shots:
        if not isinstance(shot, dict):
            continue
        changed = False
        for key in ("composition", "opening_composition", "visual_content", "performance_flow"):
            raw = shot.get(key)
            if isinstance(raw, str) and raw:
                cleaned = strip_screen_text(raw)
                if cleaned != raw:
                    shot[key] = cleaned
                    changed = True
            elif isinstance(raw, list):
                kept = []
                for item in raw:
                    if not isinstance(item, str):
                        continue
                    cleaned = strip_screen_text(item)
                    if cleaned:
                        kept.append(cleaned)
                if kept != raw:
                    shot[key] = kept
                    changed = True
        if changed:
            fixed += 1
    return fixed



# ------------------------------------------------------------------ 服装锁定
# U24 实测：林川定妆是「靛蓝交领短褐」，成片穿成深色长袍。人物服装以素材（定妆图）
# 描述为准；分镜里的造型只能补充湿、破、沾血等状态，不能换款式。
_COSTUME_LEAD = re.compile(r"^(?:身穿|身着|穿着|穿|着|系着|系|披着|披|裹着)")
_COSTUME_SPLIT = re.compile(r"、|和(?!服)|与|及|以及")
COSTUME_CONDITION_WORDS = (
    "湿透", "淋湿", "湿", "破损", "破", "撕裂", "沾血", "染血", "血迹", "血", "沾泥", "泥", "尘土",
    "灰尘", "褶皱", "凌乱", "焦黑", "烧焦", "水渍", "汗湿", "雨水",
)
_WARDROBE_CHANGE = re.compile(r"换上|换成|换了|换装|更衣|改穿|脱下|脱去|披上|穿上")


def costume_items(description: str) -> list[str]:
    """素材描述里的服装件：「…。穿A、B和C，袖口泛白，系D。；性格…」→ [A, B, C, D]。"""
    text = str(description or "")
    for sep in ("；性格", ";性格"):
        text = text.split(sep)[0]
    items: list[str] = []
    for clause in re.split(r"[，,。；;]", text):
        clause = clause.strip()
        lead = _COSTUME_LEAD.match(clause)
        if not lead:
            continue
        for part in _COSTUME_SPLIT.split(clause[lead.end():]):
            part = part.strip(" 　")
            if part and len(part) <= 24 and part not in items:
                items.append(part)
    return items


def _garment_length(text: str) -> str:
    short = any(word in text for word in ("短褐", "短打", "短褂", "短袄", "短衫", "短衣", "短上衣", "夹克", "短外套"))
    long = any(word in text for word in ("长袍", "长衫", "道袍", "长裙", "斗篷", "大氅", "长衣", "长外套", "风衣", "袍"))
    if short and not long:
        return "short"
    if long and not short:
        return "long"
    return ""


def locked_costume(shot_costume: str, asset_description: str) -> str | None:
    """分镜造型与定妆冲突时返回改正后的造型（定妆服装 + 分镜里的状态补充），否则 None。

    冲突：长短款不一致（短褐 ↔ 长袍），或定妆服装的件一件都没出现在分镜造型里。
    原文明写换装（换上 / 脱下 / 披上…）时尊重分镜。
    """
    current = str(shot_costume or "").strip()
    items = costume_items(asset_description)
    if not current or not items or _WARDROBE_CHANGE.search(current):
        return None
    asset_len = _garment_length("、".join(items))
    shot_len = _garment_length(current)
    overlap = any(item[-2:] in current for item in items if len(item) >= 2)
    if overlap and not (asset_len and shot_len and asset_len != shot_len):
        return None
    conditions = [
        part.strip()
        for part in re.split(r"[、，,；;]", current)
        if part.strip() and any(word in part for word in COSTUME_CONDITION_WORDS)
        and _garment_length(part) in ("", asset_len)
    ]
    return "、".join(items) + ("，" + "，".join(conditions) if conditions else "")


def lock_shot_costumes(shots: list[dict], descriptions: dict[str, str],
                       base_settings: dict | None = None) -> list[str]:
    """按素材描述改正每镜 start_state / end_state 的 costume；返回改动说明（中文）。"""
    changes: list[str] = []
    for index, shot in enumerate(shots or [], start=1):
        if not isinstance(shot, dict):
            continue
        for edge in ("start_state", "end_state"):
            state = shot.get(edge)
            if not isinstance(state, dict):
                continue
            for row in state.get("characters") or []:
                if not isinstance(row, dict):
                    continue
                name = str(row.get("character_name") or "").strip()
                fixed = locked_costume(row.get("costume") or "", descriptions.get(name, ""))
                if fixed:
                    changes.append(f"镜头{index}{name}造型「{row.get('costume')}」改为定妆服装「{fixed}」")
                    row["costume"] = fixed
    for row in (base_settings or {}).get("characters") or []:
        if not isinstance(row, dict):
            continue
        name = str(row.get("name") or "").strip()
        items = costume_items(descriptions.get(name, ""))
        text = str(row.get("description") or "")
        if not items or _WARDROBE_CHANGE.search(text):
            continue
        worn = "、".join(costume_items(text))
        if worn and locked_costume(worn, descriptions.get(name, "")) is None:
            continue
        kept = [c for c in re.split(r"([，,。；;])", text)]
        body = "".join(
            piece for piece in kept
            if not _COSTUME_LEAD.match(piece.strip())
        ).strip("，,；; ")
        body = re.sub(r"([，,。；;])\1+", r"\1", body)
        row["description"] = (body.rstrip("。") + "。" if body else "") + "穿" + "、".join(items) + "。"
        changes.append(f"{name}的基础设定服装改为定妆服装")
    return changes


_SPEECH_LEAD = re.compile(
    r"(?:[说问答喊](?:道|出)?|[念读]出|台词|对白|旁白|\b(?:says|asks|replies|answers|whispers))\s*[:：]?$", re.I,
)
_SENTENCE_BREAKS = "。！？.!?；;…~～\r\n"


def drop_spoken_text(value: str, lines: list[str]) -> str:
    """画面字段里不复述台词原文：引号里的台词、整句台词都换成「这句台词」。

    H3 曾把台词「打烊了」烧进画面；画面描述里出现原句会让模型更想把它写出来。
    """
    text = str(value or "")
    cores = {str(line or "").strip().strip("。！？!?，,…~～ ") for line in lines}
    # 同镜有「别回头」和「别回头看」时先匹配长句，避免短句把长句截断。
    words = "|".join(re.escape(core) for core in sorted(cores, key=len, reverse=True)
                     if len(core) >= 3 and core in text)
    if not words:
        return text
    pattern = rf"([「『“\"‘'](?:{words})[。！？!?，,…~～]*[」』”\"’'])|(?:{words})"

    def replace(match: re.Match) -> str:
        if match[1]:
            return "这句台词"
        # 「叶青喊打开门！林逸打开门，停在门槛内。」第二处是动作，不是重复台词。
        before = text[:match.start()].rstrip(" \t")
        after = text[match.end():].lstrip(" \t")
        if after and after[0] not in _SENTENCE_BREAKS + "，,":
            return match[0]
        # 读数中的小数点和千分位逗号不构成句界。
        if ((match[0][-1].isdigit() and re.match(r"[.,]\d", after))
                or (match[0][0].isdigit() and re.search(r"\d[.,]$", before))):
            return match[0]
        if (not before or before[-1] in _SENTENCE_BREAKS) and (not after or after[0] in _SENTENCE_BREAKS):
            return "这句台词"
        if _SPEECH_LEAD.search(before):
            return "这句台词"
        if before.endswith(("：", ":")):
            label = re.split(r"[。！？.!?；;\n]", before)[-1]
            if fragment_speech_lines(label + match[0]):
                return "这句台词"
        return match[0]

    return re.sub(pattern, replace, text)


def strip_spoken_from_visuals(shots: list[dict]) -> int:
    """对每镜画面字段执行 drop_spoken_text；返回改动的镜头数。"""
    fixed = 0
    for shot in shots or []:
        if not isinstance(shot, dict):
            continue
        lines = [str(item.get("text") or "") for item in shot.get("speech") or [] if isinstance(item, dict)]
        if not lines:
            continue
        changed = False
        for key in ("composition", "opening_composition", "visual_content", "scene_description"):
            raw = shot.get(key)
            if isinstance(raw, str) and raw:
                cleaned = drop_spoken_text(raw, lines)
                if cleaned != raw:
                    shot[key] = cleaned
                    changed = True
        flow = shot.get("performance_flow")
        if isinstance(flow, list):
            cleaned_flow = [drop_spoken_text(item, lines) if isinstance(item, str) else item for item in flow]
            if cleaned_flow != flow:
                shot["performance_flow"] = cleaned_flow
                changed = True
        fixed += int(changed)
    return fixed

CLIP_SYSTEM += "\n\n" + SHOT_CONTINUITY_RULES
