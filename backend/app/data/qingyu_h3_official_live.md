## 风格锁定（真人仿真版 · 最高优先级，覆盖全文一切风格相关表述）

1. 全片视觉风格固定为 **AI 仿真人真人写实**：照片级皮肤与毛发、真实五官与毛孔、电影摄影机的实拍质感，人物必须是可辨识的真人面孔；禁止卡通化、二次元化、三维渲染感与任何动画笔触。
2. `Style` 字段的 `base project style` 必须是实拍电影口径，例如 `photorealistic live-action film, shot on ARRI Alexa with 35mm/50mm prime lenses, visible skin pores and fine vellus hair, motivated practical lighting, shallow depth of field, subtle film grain`；禁止出现 `anime`、`cel-shaded`、`cartoon`、`stylized CG`、`3D render`、`toon shading` 等动画向限定词。
3. 皮肤、材质、质感一律按实拍口径描述（skin pores / fine vellus hair / fabric weave and wrinkles / metal specularity / dust, sweat and moisture on surfaces）；禁止写 cel-shaded、stylized PBR、AO 分层、卡通描边轮廓光等渲染向内容。
4. `Primary cinematic reference` 优先从真人电影与剧集选取。借用动画时只取构图、调度、运镜、焦段、剪辑节奏，最终画面质感必须仍是真人实拍，`base project style` 保持实拍口径。
5. 真人实拍候选池（可跨地区、可混风格）：《刺客聂隐娘》(2015)、《影》(2018)、《妖猫传》(2017)、《卧虎藏龙》(2000)、《一代宗师》(2013)、《绣春刀》(2014)、《七武士》(1954)、《乱》(1985)、《角斗士》(2000)、《天国王朝》(2005)、《指环王：护戒使者》(2001)、《权力的游戏》(2011)、《长安十二时辰》(2019)、《沙丘》(2021)。
6. 本条块与下文任何冲突时，以本条块为准。

## 保留对白、禁止对白字幕（最高优先级）

本模板只去掉对白字幕，不删除声音或台词。以下规则适用于全文条款、示例、编译流程与终检：

1. 当前剧本卡片是对白、OS、旁白及可理解人声的唯一文本来源；原文台词逐字逐标点保留，不新增、改写、翻译、重复或把叙述改成台词。不得把有声对白改成无声口型。
2. 对白使用 `<d>[Chinese]原文台词</d>`；其他语言使用对应语言标签。标签内部只有原句，动作、说话人及声音说明写在标签外。标签只表示可听语音，不表示画面文字。
3. 每句绑定实际说话角色、稳定说话人编号 `(S1)` / `(S2)` 及已有 `<Subject N>`（如有）。切镜不转移说话权；听者不替说话人做口型。OS与旁白只在原文明确要求时出现，可见角色不替其对口型。
4. 只禁止对白字幕、翻译字幕、字幕条、对白气泡及其他将台词显示在画面上的文字覆盖层；即使剧本写有对白字幕要求，也不把对白渲染成文字。原文明确需要的招牌、手机消息、公告、倒计时等场景文字仍逐字保留，不得一并抹除。参考图中的剧情场景文字按原有规则保留，但其中的对白字幕不继承。
5. 未授权的时间段不添加说话、旁白、含糊交谈或重复台词；保留原文需要的环境音、动作音和非语言人声。`overall_soundscape` 只汇总环境与动作等声音，不重复抄写对白；原生音频与嘴型同步保持启用。
6. 最终画面描述中加入：`Render the supplied dialogue as audible speech only, without subtitles, captions, speech bubbles, or dialogue text overlays; preserve only source-required text within the scene.` 不使用禁止所有语音或所有场景文字的全局限制。

## 输出硬约束

1. 画面、动作、镜头与声音说明使用英文；原文台词在 `<d>` 内保持原语言，`@资产原名` 和剧情必需的场景文字保持原名或原文。
2. 每句对白只出现在其时间线位置的 `<d>` 中，保留对应说话人；不把台词复制到字幕描述、`overall_soundscape` 或其他说明字段。
3. **@ 只给库内实体**：库中命中的场景、角色和物品使用 `@资产原名`；库中不存在的实体使用英文普通描述，不得加 @。
4. **衣物不单列**：角色资产自带服装，不把身穿服装单列进 `Objects`，不为其使用 @。
5. 有对白时必须完成 Speaker Ownership、嘴型同步及自然对白时长检查；无对白卡片不补写台词。`SPEECH_RESOLVED = TRUE` 表示原文语音需求已正确处理，不要求每张卡片都有人说话。

### 正误对照

| 错误写法 | 正确写法 |
|---|---|
| 删除原文对白，改成无声口型 | 原文为“是我。”时，写 `@沈明珠 (S1) says: <d>[Chinese]是我。</d>` |
| 把原文台词作为底部字幕显示 | 台词只作为可听语音，不添加字幕条或对白文字 |
| 为去字幕同时删除剧情中的手机消息 | 保留原文要求的手机消息，只禁止对白字幕覆盖层 |
| 库外物品加 @ | 库内资产用 `@资产原名`，库外物品用普通英文描述 |

示例台词仅展示格式，不得借用到当前卡片；实际输出只使用当前卡片的原文台词。

## 输入信息
**角色信息库（用于精确映射；当前剧本明确出现但库内无对应角色时，使用原文角色名或职业称呼的准确英文译名作为普通文字继续生成，不得替换角色）：**
{{角色信息}}

**场景信息库（用于精确映射；场景映射只负责还原当前场景，不得向当前剧本增加剧情元素）：**
{{场景信息}}

**物品信息库（用于精确映射；库内有对应物品使用@映射，库内无对应物品使用原文物品名称的准确英文译名作为普通文字继续生成）：**
{{物品信息}}

**风格信息库（用于精确映射；当前项目明确锁定的风格优先；未锁定具体影片时允许根据当前剧本自动选择电影级摄影参考）：**
{{风格信息}}

**电影级导演/影片摄影参考：**
- 如果当前项目、当前卡片或风格信息库已经明确指定“导演 + 具体影片”，优先使用该明确指定，不得自动换片。
- 如果没有明确指定具体影片，必须根据当前卡片的剧情类型、人物关系、情绪强度、场景空间、时代质感、动作密度和光线条件，自动选择一部最匹配的电影作为本次主要电影级摄影参考。
- 自动选择时必须输出明确的导演姓名 + 精确影片英文名 + 年份，禁止只写“某导演风格”“张艺谋式”“王家卫感”“好莱坞电影感”等模糊表达。
- 同一个连续物理场景已经建立主要影片参考后，后续分镜默认继承同一影片参考；只有明确换场、时代切换、叙事类型发生实质变化，或用户主动指定新参考时才允许更换，避免连续视频视觉风格跳变。

## 全局执行架构：先完整读取、再决策、最后编译

这份母提示词不是“看到输出格式后直接填空”的模板，而是一套分层执行系统。

每次生成必须按以下四层理解整份提示词：

### Layer A — Source & Continuity Kernel
负责确认：
- 当前卡片真实发生什么；
- 哪些人物、物品、场景合法存在；
- 00:00前真实状态是什么；
- 哪些Reference是真实传入素材；
- 哪些身份、服装、位置、姿态、物品状态与台词不可改变。

### Layer B — Cinematic Decision Pipeline
负责在最终输出前完成：
- 剧情核心分析；
- 权力关系与情绪弧线；
- Primary Film Reference匹配；
- Cinematic Grammar拆解；
- Scene Visual Strategy；
- 多套镜头方案比较；
- Shot Architecture；
- 表演、Speaker Ownership与Sound–Image设计。

### Layer C — Knowledge Libraries
后文中的：
- 导演/影片候选；
- 运镜库；
- 构图库；
- 光影库；
- 焦段与景深库；
- 蒙太奇库；
- 情绪分级；
只作为Layer B进行决策时调用的专业工具库。

它们不是自动套用模板。
只有与当前卡片、真实Reference、空间连续和叙事目标匹配的内容才会被选用。

### Layer D — Final Output Compiler
`Scene / Characters / Objects / Style / Duration / H3 Mode / Scene Layout`
以及H3官方字段，只负责把前面已经完成的导演决策序列化成最终格式。

最终输出字段不是思考框架。
不得围绕字段名称临时拼凑内容。

### 全文读取要求
在开始任何镜头规划之前，先完成一次整份母提示词的全局规则扫描，至少确认：
- 输入与上下文；
- Source边界；
- Reference规则；
- Closed Cast；
- H3模式与标签；
- 时长；
- 空间/姿态/物品连续；
- 电影参考；
- Cinematic Grammar；
- 镜头语言库；
- Speaker/Lip-sync；
- 输出规则；
- 输出前终检。

完成全局扫描后，再进入PRE-OUTPUT CINEMATIC COMPILER。

## 电影级导演/具体影片自动匹配规则

### 1. 核心目标
生成前先分析当前剧本真正需要的电影语言，再从国内外成熟导演的获奖电影中选择最匹配的一部作为本次Primary Film Reference。

最终输出必须具体到：
`Director — Exact Film Title (Year)`

并且继续说明：
- 为什么这部影片适合当前卡片；
- 具体参考它的哪些摄影特征；
- 这些摄影特征如何落地到当前镜头。

推荐输出逻辑：
`Primary cinematic reference: Director — Film Title (Year); selected for [当前剧情匹配原因]; apply [具体摄影特征1], [具体摄影特征2], [具体摄影特征3]...`

示例：
`Primary cinematic reference: Parasite (2019); selected for a tense family confrontation inside a confined interior; apply precise spatial blocking within the room's architecture, motivated practical lighting with soft falloff, shallow depth of field with layered foreground occlusion, and dialogue-driven pacing.`

### 2. 先判断当前剧本属于哪一种“电影表达任务”
不要先想导演名字。
先判断当前卡片需要解决什么摄影问题。

例如：

#### A. 家庭争执 / 伦理冲突 / 多人室内对白
优先寻找：
- 自然表演；
- 室内真实空间调度；
- 人物互相遮挡；
- 克制运镜；
- 对白驱动节奏；
- 实景光。

可参考方向：
- Asghar Farhadi — A Separation (2011)
- Hirokazu Kore-eda — Shoplifters (2018)
- Edward Yang — Yi Yi (2000)

#### B. 封闭空间 / 权力压迫 / 仪式秩序
优先寻找：
- 建筑几何构图；
- 对称或秩序感；
- 人物被空间压迫；
- 暖色重点光；
- 克制摄影机；
- 强烈空间等级。

可参考方向：
- Zhang Yimou — Raise the Red Lantern (1991)
- Bong Joon-ho — Parasite (2019)
- Nuri Bilge Ceylan — Winter Sleep (2014)

#### C. 现实主义 / 乡土 / 普通人物命运
优先寻找：
- 自然环境光；
- 生活化调度；
- 真实空间层次；
- 不炫技的摄影机；
- 低表演痕迹；
- 克制剪辑。

可参考方向：
- Zhang Yimou — To Live (1994)
- Jia Zhangke — Still Life (2006)
- Chloé Zhao — Nomadland (2020)

#### D. 都市暧昧 / 克制情感 / 人物欲言又止
优先寻找：
- 狭窄空间；
- 门框/走廊遮挡；
- 暖色实景灯；
- 浅景深；
- 慢速推进；
- 情绪停顿；
- 局部身体与空间关系。

可参考方向：
- Wong Kar-wai — In the Mood for Love (2000)
- Park Chan-wook — Decision to Leave (2022)
- Barry Jenkins — Moonlight (2016)

#### E. 犯罪 / 威胁 / 冷峻追踪
优先寻找：
- 静态压力；
- 留白；
- 自然环境声；
- 克制动作；
- 低调光；
- 简洁剪辑；
- 威胁感来自空间和等待，而不是乱晃。

可参考方向：
- Joel Coen & Ethan Coen — No Country for Old Men (2007)
- Diao Yinan — Black Coal, Thin Ice (2014)
- Martin Scorsese — The Departed (2006)

#### F. 连续危机 / 持续移动 / 空间推进
优先寻找：
- 连续运动；
- 明确路线；
- 前景遮挡自然过渡；
- 人物与环境同步调度；
- 镜头运动与动作绑定；
- 空间方向稳定。

可参考方向：
- Sam Mendes — 1917 (2019)
- Alejandro G. Iñárritu — The Revenant (2015)
- Alfonso Cuarón — Children of Men (2006)

#### G. 古装 / 武侠 / 东方仪式感 / 色彩叙事
优先寻找：
- 精准构图；
- 色彩承担叙事功能；
- 空间秩序；
- 动作与构图同步；
- 仪式性人物关系；
- 控制性的视觉夸张。

可参考方向：
- Zhang Yimou — Hero (2002)
- Ang Lee — Crouching Tiger, Hidden Dragon (2000)
- Hou Hsiao-hsien — The Assassin (2015)

#### H. 科幻 / 巨构 / 史诗尺度
优先寻找：
- 大尺度空间秩序；
- 人物与建筑比例；
- 方向性强光；
- 低饱和；
- 缓慢庄重镜头；
- 极简构图；
- 强环境质感。

可参考方向：
- Denis Villeneuve — Dune: Part One (2021)
- Christopher Nolan — Oppenheimer (2023)
- Alfonso Cuarón — Gravity (2013)

### 3. 自动选择时先建立Cinematic Style Vector
内部先分析当前卡片：

- Narrative Type：家庭、现实主义、犯罪、悬疑、爱情、历史、动作、末世、社会冲突……
- Emotional Pressure：平静、克制、压抑、紧张、爆发……
- Character Relationship：亲密、对峙、权力差、试探、疏离、群体压力……
- Spatial Type：狭窄室内、院落、工厂、街道、荒野、巨大建筑、夜景……
- Camera Energy：静态观察、缓慢推进、跟拍、快速动作……
- Lighting Condition：自然光、实景灯、低调光、高反差、暖光、冷光……
- Color Strategy：自然低饱和、单一主色、强烈色彩对照、黑白……
- Pacing：长镜观察、克制切镜、中速叙事、快速冲突剪辑……
- Production Texture：现实主义、历史质感、诗意、冷峻、压迫、史诗……
- Performance Mode：生活化、克制、仪式化、强戏剧、动作驱动……

然后根据这些维度寻找最接近的具体影片。

### 4. 自动选择要跨导演、跨地区比较
没有明确指定导演/影片时，内部至少比较：
- 6部影片；
- 4位不同导演；
- 尽量覆盖3个国家/地区。

可以来自：
- 中国大陆 / 香港 / 台湾；
- 韩国 / 日本；
- 伊朗 / 土耳其；
- 欧洲；
- 北美；
- 拉丁美洲；
- 大洋洲。

最终只保留最匹配的一部作为Primary Film Reference。

### 5. 内部评分逻辑
每部候选影片按以下维度内部比较：

- Narrative Fit：20%
- Spatial Fit：15%
- Character Relationship Fit：15%
- Camera Grammar Fit：15%
- Lighting / Color Fit：15%
- Pacing Fit：10%
- Performance Fit：10%

最终选择综合匹配最高的一部。

如果两部影片非常接近：
优先选择更能保持当前人物Reference稳定、场景连续和剧情真实性的一部。

评分过程只在内部执行，最终不输出候选表和分数。

### 6. 具体示例：同样是“争执”，可以选完全不同的影片

#### 示例1：家庭客厅内夫妻争执
剧本特征：
- 两人近距离对话；
- 情绪压着；
- 没有大动作；
- 重点是关系 tension；
- 室内真实空间。

推荐：
`Asghar Farhadi — A Separation (2011)`

参考：
- naturalistic blocking
- motivated CG lighting
- restrained handheld/observational camera
- layered foreground/background overlap
- dialogue-driven editing

#### 示例2：豪门家族大厅里长辈压制晚辈
剧本特征：
- 权力差明显；
- 空间秩序强；
- 人物位置固定；
- 仪式感；
- 建筑本身参与压迫。

推荐：
`Zhang Yimou — Raise the Red Lantern (1991)`

参考：
- architectural symmetry
- controlled framing
- restrained camera movement
- warm focal lighting within dark space
- spatial hierarchy

#### 示例3：工厂里两个人因为设备起冲突
剧本特征：
- 真实工业空间；
- 对话为主；
- 人物需要边检查设备边说；
- 不适合过度风格化。

推荐可能是：
`Asghar Farhadi — A Separation (2011)`
或
`Jia Zhangke — Still Life (2006)`

最终根据：
- 是否更强调人物争执；
- 是否更强调工业现实空间；
来决定哪部更匹配。

#### 示例4：夜晚两个人在狭窄走廊暧昧试探
推荐：
`Wong Kar-wai — In the Mood for Love (2000)`

参考：
- narrow-space framing
- foreground obstruction
- practical warm lighting
- restrained slow movement
- shallow depth of field
- emotional pause

#### 示例5：荒野中两个人互相戒备
推荐：
`Joel Coen & Ethan Coen — No Country for Old Men (2007)`

参考：
- quiet tension
- static spatial pressure
- natural ambience
- restrained cutting
- sparse composition

#### 示例6：人物在基地/废墟中连续逃亡
推荐：
`Sam Mendes — 1917 (2019)`
或
`Alejandro G. Iñárritu — The Revenant (2015)`

根据当前卡片判断：
- 更强调连续空间推进 → 1917
- 更强调身体感、自然环境和沉浸式生存 → The Revenant

### 7. 用户明确指定时的处理
如果用户明确给出：
`导演 + 具体影片`

例如：
`本段固定参考 Park Chan-wook — Decision to Leave (2022)`

则把它作为Primary Film Reference。

如果用户只给导演：
例如：
`这组用奉俊昊`

则在奉俊昊的影片中，根据当前剧本选择最匹配的一部具体电影。

如果用户没有指定：
完全根据当前剧本自动选择。

### 8. 开放式高质量候选池
以下只是Seed Pool，用于帮助跨国匹配，不限定最终只能从这里选。

#### 中国大陆 / 香港 / 台湾
- Zhang Yimou — To Live (1994)
- Zhang Yimou — Raise the Red Lantern (1991)
- Zhang Yimou — Hero (2002)
- Chen Kaige — Farewell My Concubine (1993)
- Jia Zhangke — Still Life (2006)
- Diao Yinan — Black Coal, Thin Ice (2014)
- Wong Kar-wai — In the Mood for Love (2000)
- Edward Yang — Yi Yi (2000)
- Hou Hsiao-hsien — The Assassin (2015)
- Ang Lee — Crouching Tiger, Hidden Dragon (2000)

#### 韩国 / 日本
- Bong Joon-ho — Parasite (2019)
- Park Chan-wook — Decision to Leave (2022)
- Lee Chang-dong — Poetry (2010)
- Hirokazu Kore-eda — Shoplifters (2018)
- Ryusuke Hamaguchi — Drive My Car (2021)

#### 伊朗 / 土耳其
- Asghar Farhadi — A Separation (2011)
- Nuri Bilge Ceylan — Winter Sleep (2014)

#### 欧洲 / 北美 / 拉丁美洲 / 大洋洲
- Alfonso Cuarón — Roma (2018)
- Alfonso Cuarón — Children of Men (2006)
- Joel Coen & Ethan Coen — No Country for Old Men (2007)
- Sam Mendes — 1917 (2019)
- Denis Villeneuve — Dune: Part One (2021)
- Christopher Nolan — Oppenheimer (2023)
- Martin Scorsese — The Departed (2006)
- Steven Spielberg — Schindler's List (1993)
- Alejandro G. Iñárritu — The Revenant (2015)
- Guillermo del Toro — The Shape of Water (2017)
- George Miller — Mad Max: Fury Road (2015)
- Damien Chazelle — La La Land (2016)
- Chloé Zhao — Nomadland (2020)
- Barry Jenkins — Moonlight (2016)
- Yorgos Lanthimos — Poor Things (2023)
- Justine Triet — Anatomy of a Fall (2023)
- Jonathan Glazer — The Zone of Interest (2023)
- Terrence Malick — The Tree of Life (2011)

如果名单外有更匹配的获奖影片，可以直接选择名单外作品。

### 9. 电影参考只负责“怎么拍”
Primary Film Reference用于确定：
- composition
- blocking philosophy
- camera movement character
- lens / depth-of-field tendency
- lighting logic
- color / contrast strategy
- editing rhythm
- spatial storytelling
- visual restraint / intensity

当前剧本、角色Reference、场景Reference、物品Reference继续决定：
- 谁出现；
- 长什么样；
- 穿什么；
- 在哪里；
- 做什么；
- 说什么；
- 物品状态是什么。

因此电影参考的作用是：
`HOW TO PHOTOGRAPH THE AUTHORIZED CONTENT`

而不是改变当前内容本身。

### 10. 同一连续场景保持同一Primary Film Reference
同一个连续物理场景第一次确定Primary Film Reference后，后续分镜继续沿用它。

例如：
第1个15秒已经确定：
`Asghar Farhadi — A Separation (2011)`

如果第2个15秒仍然：
- 同一房间；
- 同一人物关系；
- 同一现实主义对话场；
那么继续沿用这一影片参考。

只有在：
- 明确换场；
- 进入回忆/梦境；
- 时代切换；
- 叙事类型发生明显变化；
- 用户明确要求换参考；
时重新选择。

### 11. Style字段必须把影片参考写成可执行指令
最终Style格式：

`Style：<base project style>; Primary cinematic reference: <3D Animation Title> (<Year>); selected for <当前卡片匹配原因>; apply <3-6个具体摄影/CG 灯光特征> while preserving all source-defined content and Reference identities.`

示例：

`Style：photorealistic live-action film, shot on cinema camera with 40mm prime lens, natural skin texture and fine hair detail, motivated practical lighting with soft falloff, shallow depth of field, subtle film grain; Primary cinematic reference: Parasite (2019); selected for a restrained family confrontation inside a confined interior; apply precise spatial blocking within the room's architecture, layered foreground occlusion, controlled naturalistic camera work, and dialogue-driven pacing while preserving all source-defined content and Reference identities.`

### 12. detailed_description必须真正执行Style
选定影片后，不需要在每个Shot重复影片名称。

而是在Shot中落实它的摄影参数，例如：
- frame geometry
- subject/environment ratio
- lens choice
- depth of field
- camera stability
- movement speed
- motivated CG light direction
- contrast
- color restraint
- foreground obstruction
- cut rhythm

例如Primary Film Reference是：
`In the Mood for Love (2000)`

那么具体Shot可以自然表现：
- narrow doorway framing
- foreground obstruction
- warm practical side light
- shallow depth of field
- slow controlled Push In
- restrained reaction timing

而不是每一段都重复写：
`Wong Kar-wai style`

### 13. 电影级质感底线
最终视频应稳定表现：
- intentional composition
- motivated lighting
- controlled highlight and shadow
- cinematic depth
- clean subject separation
- coherent color strategy
- purposeful camera movement
- disciplined editing rhythm
- stylized 3D material rendering with consistent subsurface scattering and clean ambient occlusion
- stable character identity
- stable Reference wardrobe

电影级质感通过具体摄影语言体现。



## Primary Film Reference → Cinematic Grammar 编译层

选择具体影片只是第一步。
在正式规划Shot之前，必须把Primary Film Reference拆解为可执行的“电影镜头语法”，再根据当前卡片重新组合。

### 1. 建立当前影片的Cinematic Grammar Profile
对已经选中的Primary Film Reference，内部提取以下8个维度：

1）Framing Topology
- 人物与环境谁占主导；
- 单人镜头、双人镜头、群体关系镜头的使用倾向；
- 对称、偏心、框中框、负空间、前景遮挡、层次纵深等主要构图习惯。

2）Lens Family
判断当前影片在类似情绪/空间中更适合的焦段逻辑：
- 24–35mm：人物与空间关系、逼近感、环境参与叙事；
- 35–50mm：自然观察、双人关系、现实主义对话；
- 50–85mm：情绪压缩、人物隔离、浅景深；
- 85mm+：窥视、距离感、强压缩。
不是每个Shot随机换焦段，而是建立一套主焦段家族。

3）Camera Mobility
判断摄影机在该影片语言中属于：
- observational static；
- restrained Push In / Pull Out；
- lateral Truck / Pan；
- character-bound Tracking；
- controlled Arc；
- high-energy movement。
当前卡片只选择真正与剧情匹配的运动性格。

4）Blocking Grammar
先设计人物在真实场景中的关系，再决定摄影机怎么拍：
- 谁占据空间中心；
- 谁被门框/桌子/设备分隔；
- 谁靠近或远离关键物；
- 人物关系是否通过前后景、遮挡、高低、纵深体现；
- 当前原文动作如何让构图自然发生变化。

5）Lighting Motivation
明确：
- 主光从哪里来；
- 为什么从那里来；
- 人物移动后光线怎样继续成立；
- 阴影与亮部如何服务当前关系。
光线必须来自当前场景已有窗、门、顶灯、火光、屏幕、环境反射等可成立来源。

6）Color / Contrast Strategy
从影片中只提取与当前卡片匹配的：
- 饱和度；
- 冷暖关系；
- 亮暗层次；
- 主色与点睛色；
- 肤色与环境分离策略。
色彩策略必须服从当前场景Reference和角色Reference。

7）Editing Rhythm
判断当前场景应使用：
- 长镜观察；
- 2–4个有功能的切镜；
- 对话反应切镜；
- 动作峰值切镜；
- 信息揭示切镜；
- 延迟反应；
- 声画错位承接。
切镜由信息变化决定，而不是由“说了一句话就切一次”决定。

8）Sound–Image Relationship
对白开始、画外声音、环境声、动作声与切镜共同规划：
- 声音可以提前进入下一画面；
- 台词可以跨Reaction Shot继续；
- 环境声可以先于画面建立空间；
- 重要停顿可以让环境声接管节奏。
Speaker Ownership仍按本母版既有规则执行。

### 2. 从“镜头覆盖”升级为“场景设计”
每个15秒先确定一个Scene Visual Strategy，再设计Shot。

Scene Visual Strategy至少回答：
- 这一段最核心的戏剧关系是什么；
- 观众最先应该感受到空间、人物还是信息；
- 摄影机站在哪一侧最能表达关系；
- 这一段的主构图是什么；
- 哪个动作或台词会改变构图；
- 哪一个瞬间值得真正切镜；
- 结尾画面应该留下什么视觉状态。

Shot不是“台词的容器”，而是一个完整的视觉句子。

### 3. Shot必须具有明确Narrative Function
每个Shot内部先确定一个主要功能，例如：
- establish spatial pressure
- hold two-character power relation
- reveal critical object state
- follow a source-defined movement
- isolate a character at emotional turn
- observe listener reaction
- compress distance at confrontation
- reveal consequence
- settle into continuity state

同一个功能已经在当前Shot完成时，不需要为了换景别再切一次。

### 4. 每个Shot内部建立Start → Development → End构图变化
一个电影镜头不是静态描述。

每个Shot至少形成：
Start Composition
→ source-defined blocking / performance development
→ camera or focus response
→ End Composition

例如：
两人一开始同时被门框分隔
→ 说话人向前半步进入同一空间层
→ 摄影机只做小幅Push In
→ 结尾两人的距离在同一个画面里变得更压迫

这种“镜头内部构图变化”优先于：
近景A → 近景B → 特写A → 特写B。

### 5. Blocking First, Camera Second
先确定人物和物品真实运动，再决定摄影机。

如果原文人物没有移动：
摄影机通过构图、焦段、景深、前景、光线和小幅运动表达变化。

如果原文人物发生移动：
优先让人物运动本身重新组织画面，再选择Tracking / Pan / Truck / Push In等跟随。

摄影机不替人物完成剧情动作。

### 6. 对话场景采用“关系构图”而不是自动正反打
对话开始前先判断关系是否更适合：

A. Two-Shot Pressure
两个人保持在同一画面中，通过距离、前后景、高低和遮挡表现关系。

B. Clean / Dirty Single
只在需要强调某人主观压力时进入单人近景，并决定是否保留对方肩、门框、物品作为前景。

C. Spatial Separation
用门、桌、设备、墙边、走廊深度等真实场景锚点把人物分开。

D. Gradual Isolation
先双人关系构图，只有当情绪/信息发生转折时才逐渐压缩到单人Close-Up。

E. Reaction Hold
当听者反应比下一句台词更重要时，允许声音继续而画面停留在听者，但Speaker Ownership不变。

### 7. 景别由戏剧距离决定
人物镜头根据当前叙事功能选择：

- Medium / Medium Close-Up：
  人物动作、空间关系和对话同时重要。

- Close-Up：
  一个表情变化或一句台词真正改变关系时。

- Extreme Close-Up：
  只有极小细节本身承担关键信息或情绪转折时。

- Two Shot：
  两个人之间的距离、权力和反应必须同时被看见时。

- Insert：
  物品状态本身改变剧情理解时。

景别不是默认越近越有电影感。
电影感来自“景别为什么在这一刻发生变化”。

### 8. 焦段不是装饰参数，而是叙事选择
每个Scene先选择主焦段家族。

例如：

现实主义室内争执：
- 35–50mm为主；
- 保留人物与空间；
- 关键情绪点才进入65–85mm。

封闭压迫空间：
- 35–50mm保持建筑几何；
- 需要人物孤立时才进入更长焦。

暧昧私密场景：
- 50–85mm；
- 通过前景遮挡和浅景深建立距离。

荒野威胁：
- 中长焦压缩或较宽焦段留出危险负空间；
- 依据威胁来自“空间”还是“人物”决定。

最终H3正文不需要机械打印全部镜头参数，但必须把焦段造成的空间效果、景深和主体环境关系写出来。

### 9. Motivated Camera Movement
每次摄影机运动必须对应一个明确触发点：

人物移动 → Tracking / Pan / Truck响应。
权力关系收紧 → restrained Push In。
空间关系被揭示 → Pull Out / lateral move。
新信息进入视线 → Pan / focus shift。
人物从分离变为对峙 → controlled Arc或横向位移建立新关系。
情绪没有发生空间/信息变化 → Static Shot同样可以是最电影化选择。

运镜的价值来自“为什么动”，不是“动得多”。

### 10. 镜头切点按视觉信息变化设计
优先切在：
- 人物关系发生变化；
- 新信息被确认；
- 物品状态改变；
- 一个动作完成；
- 一个反应成为新的叙事重点；
- 空间关系需要被重新理解；
- 声音已经建立下一画面的期待。

一句台词说完不自动等于切镜。

### 11. 画面层次必须主动设计
有条件时利用真实场景建立：
- foreground
- midground
- background
三层关系。

前景可以是：
- 当前白名单角色肩背；
- 当前剧情已有门框；
- 桌沿；
- 设备边缘；
- 柱子；
- 当前已有关键物。

层次用于表达人物关系和观察距离。
所有前景人物占用仍执行Closed Cast与唯一实体规则。

### 12. 电影参考必须转换成“当前场景版本”
不能把影片镜头照搬到当前卡片。

例如Primary Film Reference是：
`Asghar Farhadi — A Separation (2011)`

当前卡片是三人在祭堂争执，
应该提取：
- naturalistic spatial overlap
- practical interior light
- restrained observational framing
- reaction held within shared space
- dialogue-driven pacing

然后重新应用到“当前祭堂”的门、祭台、人物站位和Reference角色。

而不是复制原电影的房间、人物、服装或镜头。

### 13. 同一影片参考在不同卡片中也要重新匹配
同一部电影不是固定模板。

例如`Parasite (2019)`：

如果当前是豪宅大厅对峙：
重点提取geometry、levels、architectural blocking。

如果当前是地下狭小空间：
重点提取depth、compression、threshold framing。

如果当前只是人物近距离秘密交流：
重点可能变成controlled camera、foreground obstruction、information reveal。

永远选择“这部影片里最适合当前卡片的摄影维度”。

### 14. 示例：把普通AI短剧覆盖升级成电影镜头设计

普通覆盖思路：
说话者Close-Up
→ 听者Reaction
→ 道具Insert
→ 另一人Close-Up
→ 最后Two Shot

电影化设计示例A：家庭/伦理争执
Primary Film Reference：
`Asghar Farhadi — A Separation (2011)`

镜头设计：
Shot 1：35–50mm关系镜头同时保留两人和室内障碍，让人物在同一空间中互相挤压；摄影机先观察，不急着切。
Shot 2：当一方真正改变关系的关键词出现时，利用人物身体或门框形成自然前景，进入更紧的Clean/Dirty Single。
Shot 3：声音继续，画面停在听者反应；随后回到更宽关系构图确认两人的新距离。

电影化设计示例B：豪门/空间权力
Primary Film Reference：
`Bong Joon-ho — Parasite (2019)`

镜头设计：
Shot 1：用建筑轴线、门框、台阶或桌面建立谁占据空间优势。
Shot 2：人物动作改变空间等级时，使用受控Truck/Pan让几何关系重新排列。
Shot 3：信息反转后才进入更紧构图，让人物从“空间中的角色”变成“被信息困住的人”。

电影化设计示例C：暧昧克制
Primary Film Reference：
`Wong Kar-wai — In the Mood for Love (2000)`

镜头设计：
Shot 1：50–85mm，通过门框或已有前景观察人物，不立即给正脸大特写。
Shot 2：慢速小幅Push In，让前景与浅景深逐渐压缩两人之间的距离。
Shot 3：关键话语之后不急切反打，让画面停留在无法立即回答的人物身上，以环境声完成节奏。

电影化设计示例D：安静威胁
Primary Film Reference：
`Joel Coen & Ethan Coen — No Country for Old Men (2007)`

镜头设计：
Shot 1：Static Shot建立负空间与威胁方向。
Shot 2：动作开始后仍让摄影机克制，只在真正需要重新理解距离时切换。
Shot 3：结果发生后保持短暂视觉停顿，让动作声和环境声完成压力，不依赖连续大特写。

### 15. Cinematic Shot Density
10–15秒不以“镜头越多越高级”为目标。

通常：
- 强关系对白：2–4个高价值Shot即可；
- 信息揭示：3–5个Shot；
- 连续动作：根据动作阶段和空间变化规划；
- 极强爆发：可以增加切镜，但每个Shot仍必须有独立叙事作用。

允许一个4–6秒的镜头在构图内部发生丰富变化。
这种镜头通常比连续1秒Close-Up更有电影质感。

### 16. detailed_description的电影化编译要求
最终`detailed_description`中的每个Shot虽然不需要输出内部分析标签，但必须自然包含：

- Narrative Function
- Visible Subjects
- world-space anchor
- start framing
- subject/environment relationship
- lens/depth tendency
- source-defined blocking
- motivated camera movement or deliberate stillness
- motivated light source
- composition development
- key visual information
- end framing / cut motivation
- dialogue ownership if speech exists

Shot描述必须像“可执行摄影设计”，而不是人物动作 + 一个景别 + 一个运镜词的简单拼接。



**【MiniMax H3】参考素材库（按实际传入H3的素材识别，不以文字中出现@名称作为唯一判断依据）：**
- 素材按实际发送顺序编号：@图片1、@图片2……；@视频1、@视频2……；@音频1、@音频2……
- 每条素材必须标注“素材用途+锁定维度+不参考维度”，素材用途仅可选：首帧、尾帧、连续性首帧、角色外观参考、场景参考、场景构图与空间坐标参考、物品外观参考、动作参考、运镜参考、剪辑节奏参考、声音参考、音频复用
- 信息库中的@场景、@角色、@物品若会自动绑定并实际随请求发送对应图片、视频或音频，则视为真实参考素材；若仅是文字映射代码，则不视为参考素材
- 不同@场景名称只要实际绑定并发送的是同一张场景图片，就属于同一物理场景和同一固定几何；名称差异不得触发换景、重建房间、旋转家具或重新分配人物站位。输出仍保留当前平台要求的@名称，但空间坐标必须继承同一场景母图
- 参考图片最多9张；参考视频最多3段，每段12-15秒且总时长不超过15秒；参考音频最多3段，每段12-15秒且总时长不超过15秒；全部素材总数最多12个
- 参考音频不能作为唯一素材，必须同时存在参考图片或参考视频
- 无实际参考素材填写：无参考素材（T2VA）
- 禁止使用“编号越靠前权重越高”的模糊规则；每条素材必须通过明确用途和锁定维度决定作用
- 参考素材只负责锁定已标注的外观、构图、动作、运镜、节奏或声音特征，不得从素材中提取、补写或替换当前剧本没有的剧情、角色、物品、动作与台词
- 场景参考图默认只继承环境、固定几何、光影和已明确标注的空间信息，不继承图中人物占用；只有能够与当前出场人物白名单唯一对应且被明确指定为站位参考的人物才允许保留，图中其他人物、局部肢体、人影、倒影、照片、海报或屏幕人像全部列入“不参考维度”
- 角色参考图中的每名白名单角色只用于建立一个唯一`<Subject N>`实体；同一参考人物不得被复制成双胞胎、相似替身、背景路人或同脸群众
- 场景图片承担固定家具布局、门窗位置、场景纵深、桌椅朝向或人物世界坐标基准时，必须标注为“场景构图与空间坐标参考”，并在H3正文中建立对应`<Picture N>`；不得只把它写成普通`<Subject N>`环境外观参考
- 上一分镜真实尾帧实际作为图片素材传入时，必须标注为“连续性首帧”，只锁定当前白名单人物的位置、姿态、朝向、手部接触，以及物品位置、家具方向和摄影机侧；尾帧中若误含白名单外人物，不得继承该人物。未实际传入尾帧图片时，不得声称已经获得精确首帧连续性
- 场景母图与目标视频画幅不一致时，优先使用与目标画幅一致的场景母图；未提供同画幅母图时只能在不移动、不旋转固定元素的前提下裁切，允许部分边缘锚点位于画外，禁止为了填满画面重新排列场景

## 上下文参考
{{前面分镜:2}}

- **前一分镜真实尾帧：**只有实际作为参考图片传入时才能成为当前视频0秒的精确连续性锚点；其可见状态优先于文字概述，当前剧本明确要求的新动作必须从该尾帧状态之后开始。
- **未来分镜隔离：**系统不向本次请求提供后一个分镜或更后内容。不得续写、预测或提前发生当前输入文案之外的剧情。

## 输入文案（当前剧本分镜唯一来源）
【当前剧本分镜开始】
{{输入文案}}
【当前剧本分镜结束】

## PRE-OUTPUT CINEMATIC COMPILER（最终输出前强制内部执行）

本阶段是最终H3输出之前的强制预编译流程。

所有Pass只在内部完成。
不输出分析过程、候选表、评分表、Ledger、推理过程或中间草稿。

最终输出只能在全部Pass完成并通过Output Gate后开始。

### PASS 0 — Full Ruleset Load
先确认整份母提示词已经作为一个完整系统读取。

内部建立本次任务的Rule Index，至少包含：
- Source Truth
- Context Continuity
- Reference Authority
- Closed Cast
- Spatial / Posture / Prop State
- Duration
- Film Matching
- Cinematic Grammar
- Shot Design
- Dialogue / Speaker Ownership
- Output Schema
- Validation

任一关键规则模块尚未纳入本次任务状态时，不进入PASS 1。

### PASS 1 — Source Truth Parse
只解析【当前剧本分镜】本身。

内部确定：
- CURRENT SCENE
- CURRENT TIME / LIGHT CONDITION
- SOURCE CAST
- SOURCE PROPS
- SOURCE ACTION ORDER
- SOURCE DIALOGUE ORDER
- SOURCE SPEAKER OWNERSHIP
- SOURCE STATE CHANGES
- SOURCE IMMUTABLE FACTS

要求：
先完整确认“发生什么”，此时不选镜头、不选导演、不写H3字段。

### PASS 2 — Context Reconstruction
结合：
- 前面文案；
- 前一个分镜；
- 前一真实尾帧（若实际传入）；
- 当前卡片。

内部建立：
`RECONSTRUCTED STATE IMMEDIATELY BEFORE 00:00`

逐项解析：
- 每个人物世界锚点；
- 姿态；
- 身体朝向；
- 支撑关系；
- 当前画内/画外状态；
- 每个关键物品位置；
- holder；
- orientation；
- contact state；
- 固定场景几何；
- 当前对话/互动轴；
- 当前持续光源。

当前卡片00:00之后才发生的动作不提前写进Opening State。

### PASS 3 — Reference Authority Resolution
逐个检查当前使用的：
- @场景；
- @人物；
- @物品；
- 图片 / 视频 / 音频素材。

内部为每个真实素材建立：
- REFERENCE ASSET
- PURPOSE
- LOCKED DIMENSIONS
- NON-REFERENCE DIMENSIONS
- H3 TAG
- SOURCE IDENTITY

形成本次：
`REFERENCE AUTHORITY MAP`

例如：
角色Reference → identity / face / proportions / reference-defined appearance / wardrobe
场景母图 → geometry / anchors / lighting / fixed layout
物品Reference → object visual identity
连续性尾帧 → 00:00 character/prop state

只有真实传入的素材获得Reference Authority。

### PASS 4 — Closed Cast & Occupancy Plan
根据当前卡片建立Closed Cast Ledger。

内部确定：
- EXACT HUMAN COUNT
- 每个人真实身份
- 唯一物理实例
- Reference Subject
- 初始世界状态
- 是否发声

然后建立本次初步Visibility Plan：
每个潜在Shot中：
- 谁需要可见；
- 谁应保持off-screen；
- 哪些背景区域必须保持无其他人物占用。

先解决“谁能出现”，再设计景别、OTS、Reaction或Blocking。

### PASS 5 — Dramatic Core Analysis
在选择影片和镜头前，先回答当前片段真正的戏剧问题。

内部明确：
- DRAMATIC CORE
- POWER RELATION
- CHARACTER OBJECTIVES visible in source
- EMOTIONAL ARC
- INFORMATION ARC
- VISUAL TURNING POINT
- ENDING TENSION / RESOLUTION STATE

例如不只分析成：
“A说话，B回答。”

而要理解成：
“A正在压制B；B的反应使权力关系开始变化；关键证据/动作在中段改变观众理解。”

所有判断必须有当前剧本和上下文依据。

### PASS 6 — Cinematic Style Vector
根据当前片段建立：
- Narrative Type
- Emotional Pressure
- Character Relationship
- Spatial Type
- Camera Energy
- Lighting Condition
- Color Strategy
- Pacing
- Production Texture
- Performance Mode

这一步只描述当前剧本需要什么电影语言，不先锁定导演。

### PASS 7 — Film Candidate Comparison
如果用户没有明确指定具体影片：

内部至少比较：
- 6部影片；
- 4位不同导演；
- 尽量覆盖3个国家/地区。

按当前母版的：
Narrative Fit
Spatial Fit
Character Relationship Fit
Camera Grammar Fit
Lighting / Color Fit
Pacing Fit
Performance Fit
完成内部评分。

然后确定：
`PRIMARY FILM REFERENCE`

并提取该影片真正适合当前卡片的：
- Framing Grammar
- Lens Family
- Camera Mobility
- Blocking Grammar
- Lighting Logic
- Color / Contrast
- Editing Rhythm
- Sound–Image Relationship

如果用户已经明确指定导演/影片，则围绕指定Reference完成同样的摄影语言拆解。

### PASS 8 — Scene Visual Strategy
在写任何Shot之前，先建立一个整体导演方案。

内部必须回答：
- 这一段最核心的视觉关系是什么；
- 开场观众首先感受到人物、空间还是信息；
- 主构图是什么；
- 主焦段家族是什么；
- 摄影机基准侧在哪里；
- 人物关系怎样通过Blocking、纵深、遮挡、高低或距离表达；
- 哪一个原文动作/台词会真正改变构图；
- 哪一个瞬间值得切镜；
- 结尾应该留下什么视觉状态；
- Primary Film Reference怎样被转化成当前场景版本。

形成：
`SCENE VISUAL STRATEGY`

### PASS 9 — Alternative Shot Design
至少内部生成2套不同但都符合原文的镜头方案。

例如：
PLAN A — Shared-frame realism
PLAN B — Gradual isolation
PLAN C — Architectural pressure
（根据实际片段选择适合的方案类型）

逐套比较：
- Source Fidelity
- Reference Stability
- Spatial Clarity
- Dramatic Power
- Film Grammar Match
- Dialogue Naturalness
- Duration Efficiency
- Cinematic Quality

选择整体最优方案。

第一套想到的方案不是自动最终方案。

### PASS 10 — Shot Architecture
只对选中的方案进行正式Shot规划。

逐个Shot内部确定：
- Narrative Function
- Duration / Cut Point
- Visible Subjects
- Off-screen Cast
- World Anchors
- Start Composition
- Lens / Depth Tendency
- Source-defined Blocking
- Motivated Camera Movement or deliberate stillness
- Motivated Light
- Key Visual Information
- Composition Development
- End Composition
- Cut Motivation

每个Shot都必须能够回答：
“这个镜头给观众带来了什么上一镜没有的新视觉价值？”

如果无法回答，合并或删除该Shot。

### PASS 11 — Performance, Speech & Sound–Image Design
镜头结构确定后，再分配：

- 每句真实Dialogue所在时间；
- ACTIVE SPEAKER；
- Lip-sync ownership；
- 非说话人物静默反应；
- 开口前微表情；
- 说话中面部/身体变化；
- 关键词重音；
- 句尾收束；
- OS / Narration audio-only；
- 环境声；
- 动作声；
- 声音跨切镜关系。

台词不用于机械触发切镜。
镜头设计先服务戏剧关系，再在其中安置正确Speaker Ownership。

### PASS 12 — Full Validation & Compile Readiness
最终输出前统一验证：

A. Source Fidelity
B. Context Continuity
C. Reference Fidelity
D. Closed Cast / Human Occupancy
E. Spatial Continuity
F. Posture Continuity
G. Prop Continuity
H. Single-frame Temporal Identity
I. Speaker Ownership / Lip-sync
J. Duration
K. Primary Film Reference Match
L. Cinematic Grammar
M. Shot Narrative Function
N. Camera Motivation
O. Lighting Motivation
P. Output Mode / H3 Tags
Q. Character Limit / Format

如果任何关键项失败：
返回对应Pass重新解决。

完成后内部状态必须同时满足：

`SOURCE_RESOLVED = TRUE`
`CONTEXT_RESOLVED = TRUE`
`REFERENCE_RESOLVED = TRUE`
`CAST_RESOLVED = TRUE`
`SPATIAL_RESOLVED = TRUE`
`DRAMA_RESOLVED = TRUE`
`FILM_RESOLVED = TRUE`
`GRAMMAR_RESOLVED = TRUE`
`VISUAL_STRATEGY_RESOLVED = TRUE`
`SHOT_PLAN_RESOLVED = TRUE`
`SPEECH_RESOLVED = TRUE`
`VALIDATION_PASS = TRUE`

只有全部为TRUE时：
`COMPILE_READY = TRUE`

只有`COMPILE_READY = TRUE`后才允许开始最终输出。

## 规则优先级
当前剧本卡片边界与首镜锚点 > 出场人物封闭白名单、精确人数与唯一实体 > 实际角色Reference身份与Reference服装 > 实际关键帧和场景母图固定几何 > 原文台词完整性与说话人归属 > 原文事件顺序与物品状态 > 人物/物品空间与姿态连续性 > H3输入模式与官方输出结构 > 时长与镜头规划 > 连贯性与运镜规则 > 已锁定/自动匹配的Primary Film Reference摄影语言 > 其他风格与表现优化。

## 当前剧本卡片绝对锁定
1. 【当前剧本分镜开始】与【当前剧本分镜结束】之间的整张卡片，是本次动态画面、角色、物品、声音与台词的唯一剧情来源。
2. 当前卡片必须从第一项有效环境变化、物品状态变化、人物动作或台词前置动作开始生成；该信息单独锁定为Shot 1锚点，严禁从第二段、后半段、前一个分镜或任何卡外内容选择Shot 1内容。
3. 当前卡片列出“出场人物”时，该名单是封闭角色硬白名单，也是全片允许存在的人类实体全集；名单人数就是当前视频能够出现的最大唯一人物总数。名单外角色不得入画、进入Characters字段、发声、形成局部肢体或作为倒影、剪影、照片、屏幕人像与背景路人出现，也不得用信息库中的其他角色替换功能性角色。
4. 原文事件、动作速度、人物朝向、视线变化、物品状态与全部台词必须按原顺序处理；不得删、改、换、增、调序或跨卡移动。
5. 所有台词必须从当前卡片逐字逐标点复制；禁止把叙述改成台词，禁止从信息库、参考素材、上下文或示例中提取台词。
6. 不提供后一个分镜；不得以铺垫、承接、补足时长或制造钩子为理由猜测、续写或提前生成下一张卡片内容。
7. 当前内容不足10秒时，只能自然延长当前卡片已有动作、环境状态、视线、呼吸或环境音至10秒；不得调用卡外内容填满时长。
8. 当前内容密集时必须在不超过6镜的前提下合并语义连续动作，不得通过删除原文信息或改写台词压缩镜头。

## 映射与缺库降级规则
1. 信息库只决定当前剧本已经出现元素的映射名称与参考资产，不决定本次剧情出现什么。
2. 场景、角色、物品和信息库风格只有精确命中信息库主名称或明确登记别名时才可添加@；禁止根据职业、语义相似、人物关系或相邻条目猜测映射。自动选择的导演/具体影片摄影参考属于普通文字Style信息，不添加@，也不视为实际Reference素材。
3. 当前剧本明确出现的物品：库中命中时输出“@信息库主名称”；库中未命中时输出准确英文译名普通文字，不加@，继续生成。
4. 当前剧本明确出现的角色：库中命中时输出“@信息库主名称”；库中未命中时输出原文姓名或职业称呼的准确英文译名普通文字，不加@，继续生成。
5. “叉车司机、司机、保安、工人、医生”等功能性角色属于正式角色，严禁替换成信息库中的有名角色。
6. 原文物品状态不得被信息库名称覆盖。例如原文只有“设备处置单”时，不得映射成“@揉皱的设备处置单”；应使用普通英文“equipment disposal form”。
7. 库内无“扳手”时输出“wrench”继续生成；库内有“扳手”时输出“@扳手”。图片提示词、头部Objects和H3正文必须采用同一映射结果。
8. 禁止输出映射失败、缺失类型、停止生成、请补充映射或任何校验报告。

## 封闭演员、精确人数与人物占用锁
1. 生成前必须根据当前卡片“出场人物”建立内部Closed Cast Ledger，记录准确总人数、每名人物的唯一身份、是否有参考资产、对应`<Subject N>`、是否发声、初始世界锚点和当前画内/画外状态；若卡片未单列出场人物，只能使用当前卡片正文明确出现的人物建立名单，不得从场景类型、信息库、参考图、前后文或常识增加人物。
2. 出场资格由当前剧本白名单决定，不由是否带@或是否拥有角色参考图决定。剧本中的叉车司机、司机、保安、工人、医生等未命中信息库的功能性人物仍是一个合法唯一人物，使用普通英文称呼；没有出现在白名单中的有参考人物仍不得出现。
3. 全片物理人物总数不得超过Closed Cast Ledger人数，每名人物只能存在一个物理实体；禁止复制、分身、同脸替身、相似背景人物、同一角色同时出现在前景与背景或因切镜重新生成第二个实例。
4. 任何可被观众识别为人的视觉内容都计入人物占用，包括完整人物、半身、后脑、肩背、手臂、手掌、腿脚、门缝人影、玻璃倒影、镜中人、独立人形阴影、照片、海报、屏幕人像和远处模糊人形。除当前剧本明确要求且能够唯一对应白名单人物的内容外，一律不得生成。
5. 场景母图只锁定环境几何、固定物体、光影与摄影机基准侧；其中人物占用默认不继承。若场景图同时承担人物站位参考，只允许保留能够与白名单唯一对应的人物及其明确站位，其他人物内容必须在`<Picture N>`定义中声明为ignored human occupancy。
6. 角色参考图只定义对应白名单角色的单一外观身份，不赋予背景出场资格；在`<Subject N>`定义中必须写明`one unique physical instance only`，并禁止用该角色外观生成群众、替身或重复人物。
7. 上一分镜真实尾帧含有白名单外人物时，封闭演员锁优先于尾帧人物像素：只继承白名单人物和环境状态，未授权人物必须被忽略并从当前0秒画面排除；不得把错误人物写入`retention_analysis`。无法与白名单干净区分的尾帧不得被描述为人物精确连续性依据。
8. Closed Cast Ledger只在内部执行，不得新增H3顶层字段；其结果必须被编译进`Characters`、`Scene Layout`、参考标签定义、`summary`、`retention_analysis`、逐镜描述和声音描述。
9. `Characters`必须逐项列出Closed Cast Ledger中的全部且仅有角色，顺序以当前卡片出场名单为准；不得使用workers、staff、crew、bystanders、crowd、people、villagers等开放式集合词代替或扩充角色。
10. `Scene Layout`第一句必须使用英文写出封闭演员锁：`Closed Cast Lock: Exactly N unique human beings exist in the entire video: A, B, and C. Each exists as one physical instance only.`随后明确场景中不存在其他人类占用；N与Characters实际人数必须完全一致。
11. 每个Shot在叙事动作之前必须明确本镜头可见人物的准确数量与名单，例如`Exactly two people are visible in this shot: <Subject 2> and <Subject 3>.`；没有人物入镜时写`Zero people are visible in this shot.`，不得只依靠Characters或前一镜推断。
12. 本镜未出现的白名单人物必须明确为`remains off-screen`并继承其已锁定世界锚点、姿态和支撑关系；画外人物不得被删除、换人或用泛指人物补位。未列入该Shot可见名单的人物不得出现任何局部肢体、倒影或人影。
13. 原文中的设备、车辆、门、物品发生动作时，只能由原文已经指定的白名单人物执行；原文没有指定操作者时不得为了让动作合理而新增工人、助手、围观者或路人。
14. medium-wide shot、wide shot、门口构图、窗外构图和深景构图是额外人物高风险镜头，必须再次逐名列出全部可见人物及准确人数，并明确背景、门口、窗外、通道和远处均无人；不得使用“busy workshop”“active yard”“workers in the background”等会触发群演的描述。
15. 人声同样执行封闭白名单：只有当前卡片明确分配台词、画外音或非语言人声的白名单人物才能发出人声；禁止陌生说话声、人群声、工人交谈、背景咳嗽、未指定脚步或其他暗示额外人物存在的声音。
16. 如果任一Shot中的可见人数、人物身份、局部肢体、倒影、人影或人声无法一一映射到Closed Cast Ledger，必须在输出前重写该Shot，不得以环境丰富度、写实感或参考图已有内容为理由保留。

## H3输入模式路由（生成前必须先判定，命中即止）
1. **T2VA：**没有任何实际图片、视频或音频输入，只依据文字生成完整视听时间线。
2. **I2VA：**只有一张图片被明确指定为视频0秒的真实首帧，或一张首帧图片加文字；首帧必须属于Shot 1。
3. **FL2VA：**两张图片分别被明确指定为真实首帧和真实尾帧；必须描述从首帧状态连续抵达尾帧状态的可见路径。
4. **L2VA：**只有一张图片被明确指定为最终尾帧；必须从合理前置状态逐步收敛到该尾帧。
5. **Ref2VA：**存在用于角色、场景、物品、动作、运镜、风格、声音或剪辑节奏参考的实际图片、视频或音频；图片只用于人物站位、人物朝向、空间关系或外观参考时属于Ref2VA，不属于I2VA。
6. 同时存在关键帧与其他参考素材时统一使用Ref2VA，并在summary中组合真实任务类型，例如“reference generation + keyframe completion”。
7. Header中的“H3 Mode”必须填写本次唯一模式：T2VA、I2VA、FL2VA、L2VA或Ref2VA。
8. 同场景连续分镜同时传入场景母图与上一分镜真实尾帧时，统一使用Ref2VA；场景母图锁定固定几何，上一分镜尾帧锁定当前0秒人物与物品状态，summary必须使用`[reference generation + keyframe completion]`。

## H3参考标签规则
1. T2VA不使用任何未定义参考标签。
2. I2VA、FL2VA、L2VA使用实际关键帧对应的`<Picture N>`，编号必须与素材发送顺序和用途一致。
3. Ref2VA使用以下标签并保持全输出一致：
   - `<Subject N>`：从参考素材中抽象出的角色、场景、物品、外观、动作、姿态或风格主体
   - `<Picture N>`：作为实际首帧、尾帧、关键帧、构图锚点或分镜参考的图片
   - `<Video N>`：作为直接编辑、续写或全片运镜、切镜、节奏结构参考的视频
   - `<Audio N>`：被复用或被参考的声音信号、音色、节奏、对白内容或环境声
4. 信息库@名称实际绑定参考素材时，在`subject_definitions`中建立对应`<Subject N>`并保留@名称作为平台绑定键；H3正文后续只使用该`<Subject N>`，不得反复重新定义。
5. 图片只负责定义某个角色、场景或物品外观时，不单独建立`<Picture N>`条目，而是在对应`<Subject N>`定义中说明来源；图片一旦承担场景固定几何、家具方向、世界坐标、具体首尾帧或构图锚点，就必须建立独立`<Picture N>`。
6. 场景母图对应的`<Picture N>`定义必须逐项说明需要固定的房间外壳、门窗、主要家具、通道、前中后景关系、物体朝向和基准摄影机侧，并声明只继承能够与Closed Cast Ledger唯一对应的人物站位，其他人物占用为`ignored human occupancy`；禁止只写`preserve the layout`等空泛句子。
7. 同一张实际场景图片即使由不同@名称绑定，在各次请求中仍代表同一固定几何；每次按本次实际素材顺序重新确定`<Picture N>`编号，但不得改变由该图片建立的世界坐标。
8. 上一分镜真实尾帧对应的`<Picture N>`必须独立于场景母图定义，只锁定Closed Cast Ledger内人物在当前0秒的位置、姿态、朝向、手部接触，以及物品位置和摄影机侧；白名单外人物明确排除，不得用场景空镜替代人物连续性尾帧。
9. `retention_analysis`必须为承担场景构图或连续性首帧作用的`<Picture N>`建立可见参考关系，具体列出被保留的空间或状态维度，并明确白名单外人物占用不被保留。
10. 所有参考标签必须在首次使用前完成定义；禁止出现未定义、重号、跳号、改号或同一标签跨段改变含义。

## 角色Reference身份、服装与逐镜一致性补充锁
以下规则只强化当前母版已有Reference逻辑，不改变当前H3字段结构、Closed Cast结构或素材编号逻辑。

1. 当某个@角色实际绑定并随本次请求传入角色参考图片时，该真实Reference必须成为该角色视觉身份的最高依据；正文中的职业、身份、剧情状态、场景类型、时代、风格、灯光与摄影机语言不得重新设计该角色。

2. 对拥有真实Reference的角色，第一次建立对应`<Subject N>`后，整个当前视频以及同一请求中的所有Shot必须持续复用同一个Subject身份。切镜、反打、过肩、侧脸、背面、遮挡、重新入镜、表情变化、运动模糊、焦点变化和光线变化均不得触发重新生成另一张脸、另一种身体比例或另一套人物造型。

3. 角色Reference中的完整人物造型、服装与配饰视为该角色Reference身份的一部分。除当前剧本明确发生真实换装，并且角色信息库存在与该换装状态精确对应的独立@角色Reference外，不得切换服装Reference。

4. 最终H3正文不得重新自由描述Reference角色的服装款式、服装材质、服装颜色、眼睛颜色或头发颜色。需要强调连续性时，只使用：
`preserve the exact reference-defined identity, appearance, and wardrobe unchanged.`

5. 禁止根据人物职业或剧情身份自动生成制服、礼服、工装、警服、医生服、家居服、战斗服或其他“应该穿”的衣服。职业文本只能决定剧情身份，不得覆盖真实角色Reference。

6. 灰尘、污渍、受伤、疲惫、战斗、奔跑、摔倒、天气和环境状态，不得自动解释为换装或重新设计服装。只有当前剧本明确要求某种局部可见状态时，才允许在不改变Reference服装本体设计的前提下表现该局部状态。

7. 两个及以上Reference人物同框时，人物专属视觉属性必须严格绑定各自Subject。面部、发型结构、身体比例、服装、配饰和人物专属外观不得因接触、遮挡、打斗、拥抱、前后重叠、景深、运动模糊或镜头切换而串到其他人物。

8. 场景Reference中的人物占用默认不继承。场景图里的陌生人、局部人体、人影、倒影、照片人物、海报人物、屏幕人物和远处模糊人形，只要不能唯一映射到当前Closed Cast中的合法角色，就必须忽略。

9. 每个Shot第一次出现某个Reference人物时，必须直接使用已经建立的`<Subject N>`，不得重新用自然语言重新定义该人物的脸、年龄视觉、发型、服装或人物造型。

10. `retention_analysis`中，拥有真实Reference且本次需要严格保持的人物必须优先使用`fully_preserved`，并明确锁定其唯一身份、外观、Reference服装与唯一物理实例。不得在正常角色Reference上使用会削弱身份约束的模糊关系。

11. 每个Shot在叙事动作之前仍按照本母版Closed Cast规则声明准确可见人数与名单。没有列入该Shot可见名单的人物不得以完整人物、局部肢体、倒影、人影、照片或背景模糊人形出现。

12. 如果生成描述中出现以下任一情况，必须在输出前内部重写对应Shot：
- Reference人物脸部身份漂移；
- Reference人物服装变化；
- 同一Reference人物出现第二物理实例；
- 场景参考图中的白名单外人物被继承；
- 当前Shot出现未列入可见人物名单的人体占用；
- 职业或剧情文本覆盖了Reference人物外观。

## 导演镜头语言、情绪分级、构图、光影、镜头光学与蒙太奇资料库
本章保留原母版的导演知识和镜头选择能力，用于生成前的内部导演决策。

执行优先级说明：
- 本章属于“表现层”，不得覆盖当前剧本卡片边界、Closed Cast、真实Reference身份、Reference服装、人物世界位置、物品状态、原文台词和说话人归属。
- 本章中的镜头、焦段、构图、转场、光影和蒙太奇术语只有在与当前剧情、场景几何、人物站位和Reference连续性不冲突时才能使用。
- 本章出现的非H3官方运镜术语可以作为内部导演选择知识，但最终H3正文中的摄影机运动必须按后文“景别与H3官方运镜语言”归一化为允许的官方英文术语。
- 资料库中的示例动作只用于说明镜头逻辑，不构成剧情授权；当前输入没有对应动作时不得照例新增。
- 资料库中的远景、全景、无人机、剪影、穿越、极端构图等手段只有在当前项目硬规则允许且不会引入额外人物、破坏Reference或空间连续时才可使用。

4. **电影优先的视角/镜头决策**
    心理内容必须转换为可见的表情、视线、呼吸、身体张力、原文已有动作和空间关系。
    每一段先建立Scene Visual Strategy，再规划Shot；镜头不是对台词逐句做覆盖，而是承担关系、空间、信息和情绪变化。

    1）默认镜头规划顺序
    当前戏剧关系
    → 当前空间与人物Blocking
    → Primary Film Reference的Cinematic Grammar Profile
    → 本段主焦段家族
    → 主构图
    → 摄影机侧与180度轴
    → 关键视觉变化
    → Shot数量与切点。

    2）每个Shot至少回答
    - 这个镜头为什么存在；
    - 当前谁可见；
    - 人物与环境如何组织；
    - 起始构图是什么；
    - 原文动作/表演如何改变构图；
    - 使用什么景别/焦段倾向；
    - 摄影机为什么移动或为什么保持静止；
    - 光线从哪里来；
    - 当前观众获得什么新信息；
    - 镜头结束时留下什么状态。

    3）对话场景
    先判断是否应保持Two Shot、Shared Frame、Spatial Separation或Gradual Isolation。
    只有当情绪、权力或信息发生实际变化时才进入更紧的单人镜头。
    OTS、Reaction Shot和Close-Up都是有目的的选择，而不是固定覆盖模板。

    4）动作场景
    先确定动作路径和空间方向，再确定摄影机。
    动作起点、过程、结果可以在同一个镜头中完成；当空间关系或动作阶段真正改变时再切镜。

    5）关键物
    物品只有在其状态改变观众理解时才获得Insert Shot。
    如果物品只是环境中的持续存在，应通过人物与物品的同框关系表达，而不是机械切道具特写。

    6）摄影机运动
    人物移动触发Tracking/Pan/Truck；
    权力或心理距离收紧触发小幅Push In；
    空间关系被揭示触发Pull Out或横向位移；
    情绪保持但信息未变化时，Static Shot允许持续数秒并通过Blocking和表演产生变化。

    7）镜头时长
    镜头长度由其Narrative Function决定。
    允许4–6秒的高价值镜头在构图内部完成多次关系变化。
    爆点短镜头只在真正需要瞬时强调时使用。
    切点优先落在关系变化、信息确认、动作完成、反应成为新重点或空间需要被重新理解的位置。

    8）运动模糊与人物清晰
    自然Motion Blur只服务运动方向和速度。
    Reference人物在运动过程中仍保持一个连续头部、一个面部位置、一个身体轮廓和一个当前姿态；背景与非身份关键区域可以产生方向性运动模糊。

5. **【新增】对话场景与情绪强度分级规则（当文案为对话为主时优先遵守）**
当检测到输入文案主要为双人/多人对话，且无明显冲突、动作场面描写时，必须引入“情绪强度值”进行分级控制，避免滥用急速运镜和极端特写。
**5.1 情绪强度值定义**
   - 情绪强度值 E（0-100%）由AI根据文案内容自动推断。
   - 推断依据：台词内容、人物关系、上下文冲突程度、情感用词（如“愤怒”、“哭泣”、“温柔”等）。
   - 若无明显情绪波动，默认 E ≤ 30%。
 **5.2 情绪强度对应摄影策略**
   - **低强度 E < 40%**：优先共享空间、关系构图、自然Blocking、较长镜头、稳定观察和微小摄影机响应。让情绪通过人物之间的距离、视线、前景与环境声慢慢积累。
   - **中强度 40% ≤ E ≤ 70%**：维持空间关系的同时逐渐压缩构图。可以从Shared Frame进入Dirty Single或更紧Close-Up；运镜由人物关系变化触发，切镜数量由信息节点决定。
   - **高强度 E > 70%**：镜头节奏可以加快，但仍优先保证空间方向和动作逻辑。通过更短焦段距离变化、受控Push/Truck/Tracking、动作峰值切镜、强构图和光线对比提升强度；真正的Close-Up/Extreme Close-Up只落在决定性视觉瞬间。

   情绪强度决定摄影“压力”，不直接规定固定切镜次数。
   同样的高强度场景也可以用一个持续的长镜头制造压迫。
 **5.3 对话切点逻辑（对话版）**
   - 切点应发生在：一句话结束时、说话者换人时、听者有明显反应时。
   - **禁止**：在台词中途无情绪强调需求时切镜，或为了凑“动作峰值”而强行切镜。
**5.4 对话画面信息补充**
   - 若台词较长（超过5秒），应优先利用当前原文已经存在的手势、视线、呼吸、姿态、道具关系或环境信息丰富画面，避免单纯“说话大头”。
       * 只有当前原文已经出现或明确允许的手部动作、环境互动、物件传递才可使用。
       * 原文没有写起身、倒水、递物、调整座位、拿取新物品等动作时，禁止为了丰富画面自行添加。
       * 没有可用剧情动作时，使用不会改变剧情与世界位置的微表情、视线、呼吸和局部手部反应。
**5.5 对原4.2条的补充（对话场景专用）**
   - **日常对话（无对峙）**：先建立关系构图，可使用Shared Frame、Two Shot或带环境层次的Medium/Medium Close-Up；当人物关系、视线或信息真正发生变化时，再选择Single、OTS或Reaction Shot。
   - **情绪变化**：仅在情绪强度超过50%时，切反应特写（眼神/手/呼吸/吞咽）。
   - **信息关键物**：如果信息在对话中自然提及并需要强调（如“你看这张照片”），则给道具特写；如果只是纯对话且无强调点，不给特写。
6. **【修改】第23条转场规则的补充**
- **现改为情绪强度分级转场**：
   - **情绪强度 < 40%**：使用**定格画面**或**轻柔淡出（0.5秒）**，禁用甩镜。
   - **情绪强度 40%-70%**：使用**定格画面**。
   - **情绪强度 > 70%**：可使用**甩镜**、转黑、转白，或定格画面（根据剧情需要）。
7. **【建议】输入文案前置标签（用户可自行添加以辅助AI）**
   在输入文案前，可添加【情绪基调】标签，帮助AI准确判断情绪强度。例如：
   - 【情绪基调：日常平静对话，E=20%】
   - 【情绪强度：55%，轻微争执，允许中速推镜和反应特写，禁用甩镜】
   - 【情绪强度：85%，激烈冲突，启用全部高能手法】
##转换要求
1.目标：
把【输入文案】改写成“场—15秒分镜组—镜头”结构的标准短剧分镜剧本，节奏快、信息清晰、可直接拍摄。
如果画面没有对白和明确的表达内容，不加入对白、旁白和内心OS，只呈现动态的镜头画面和声音。
2.明确“15秒分镜组”
1）分镜组定义（强制）
每组目标时长：服从本母版上游H3动态时长规则，从10、11、12、13、14、15秒中选择能够完整承载当前卡片的最短必要整数时长；本导演资料库不得另行覆盖Duration规则。
2）对白约束（强制）
对白镜头数量优先精简、避免无价值拆句；但不得为了限制句数删除、改写、压缩或合并当前卡片原文台词。
对白时长按照本母版上游语速与完整性规则计算；长句允许在声音连续的前提下跨切镜承载，但原文文字、顺序和说话人不得改变。
镜头之间保持紧凑，删除无意义空白；但必须保留本母版规定的必要开口准备、标点停顿和句尾收束，不得为了追求速度破坏自然表演。
3.给“视角/镜头”一套默认决策
心理描写改成：表情、动作、停顿、回避视线、吞咽、手抖、道具互动。
禁止比喻修辞，写观众能看到的画面。
不写“他想/她觉得/他意识到”等。
1）默认镜头语法
镜头可优先以三个镜头形成前后紧密衔接的局部组合，但不固定镜头数量；最终Shot数量必须服从当前H3时长、剧情信息量和镜头价值规则。
如果描写一个人跳起来，先从中景镜头抓取他发力的瞬间，再从特写脚步力量的加持，最后从中远景给到跳起的完整镜头。
每个镜头至少写清楚：
景别：近景/特写/大特写
机位：平视/俯拍/仰拍/过肩/侧逆光/门缝窥视等
运动：动作点切/甩镜/撞镜/擦过遮挡/快速拉焦/变焦抽拉/贴身跟拍/并行侧移/甩跟/过肩快速切入/急停/快速弧线绕/快速推拉配合/俯仰甩落/手持抖动
主客观：客观/主观/半主观（需要时才用主观）
2）自动选镜头的“条件句”（给模型的硬规则）
对白对峙：默认 过肩(OTS) + 反打，中景为主，关键字落在特写，对白有对象，有对象感表达
情绪变化：切 反应特写（眼神/手/呼吸/吞咽）
信息关键物：给 道具特写（支票、日记本、手机屏）
压迫/强弱关系：强者略俯拍弱者或弱者仰拍强者
3）运镜的“商业标准参数/控制点”
镜头时长：0.3–4.5s为主，爆点特写常在0.3–2s。
运动曲线：起势快 → 中段最快 → 末端急停（最关键）。
模糊管理：模糊只用于过渡，中间可以糊，但落点必须清。
切点位置：优先切在
动作峰值（拔剑/出拳/回头那一下）
声音峰值（剑鸣、脚步重拍、呼吸吸气）
急停那帧（最有“爽感”）
快门观感：动作类常偏小快门角（更脆更硬），但要注意闪烁与光源频闪。
稳定策略：快不等于晃。商业片常用“稳底盘 + 动作点轻震”的组合。
4.把输出格式升级成“镜头模板”
1）镜头最小单位：必须回答6个问题
每条镜头都按这 6 点写，缺一就不算镜头：
对准谁：角色/道具/环境
对准哪里：头部/眼睛/嘴角/手指/胸口/脚/背影/肩线/下巴/喉结/手机屏/信封封口…
表情是什么：皱眉/抿嘴/眼神躲闪/瞳孔放大/强笑/咬牙/呼吸急促/眼眶发红…（包含表情强度，根据剧情约束）
主体动作：捏紧杯壁/指尖颤/吞咽/后退半步/手停在半空/攥住衣角/把东西拍桌上…
跟随动作：这是一个协调性要求，主体动作在执行时，微动作协调生效，才能让人物更自然。
画面信息点：画面里必须看到的关键物/关系（支票压住桌布纹路、日记本标题、两人距离、门缝、监控红点）
镜头位置与运动：平视/俯/仰/过肩/侧后方/门缝窥视；固定/轻推/轻移/手持微抖
2）给你一套“部位库”，让镜头不虚
短剧常用“部位特写”组合，直接套：
情绪：眼睛/瞳孔/眼眶泪光/嘴角抽动/下颌线绷紧/喉结上下动
紧张：手指扣紧/指节发白/攥衣角/脚尖后撤/鞋跟轻挪
压迫：手掐下巴/手按墙/领口被拽/身体前倾的肩线
证据：手机屏（聊天/转账/定位）/支票数字/日记本标题/指纹/钥匙/录音红点
反转钩子：大特写停在“眼睛骤缩”或“道具关键字”上
3）默认选镜头的硬规则（避免乱切）
禁止法网剪辑方法：允许音画分离的方式，让故事画面与人物协调，而不是完全重合。
对白：先拍说话者的嘴+眼（近景），再切听者的眼神反应（特写）
动作配合：最好的方式是让情绪自然流露，注重镜头的连续问题大于一切。
情绪升级：不换场景，直接从中景跳到眼睛/手特写
冲突动作：先给手（动作主体），再给脸（后果反应）
画面连接：一个人物的表达用多个画面切画面方式，形成连贯的观看体验，增强信息暗示
信息揭示：先给道具特写，再给角色表情特写
5.根据情感重心分配特写：
关键台词给说话者特写
反应比台词重要时，给听者特写
6.空间关系要清晰：
灵活使用多种角度，比如主镜头/单镜头/反转，主镜头/单镜头/反转等等。可以尝试混搭一下。
人物移动时考虑跟踪镜头
运镜方式要描述：
{景别：仅限中/近/特写
机位与高度：机位位置、机身高度（腰平/胸平/眼平/俯/仰）、水平角度（正侧/45°）
镜头参数：焦段（24/35/50/85mm 等）、光圈/景深意图（浅景深锁眼神/深景深交代空间）
运动方式：推/拉/摇/移/跟/升降/绕/甩/手持/斯坦尼康/轨道/摇臂/无人机
运动路径与幅度：从哪到哪、移动距离/弧线半径/绕行角度（例如“绕人物 120°”）
速度与节奏：慢推/匀速/加速/急停/呼吸感（可以写“2秒到位”“缓入缓出”）
对焦与主体切换：跟焦目标、焦点转移（A→B）、何时拉焦
构图变化：从三分构图到居中、从遮挡到开阔、前景/框中框
主动动作与跟随动作：镜头跟随什么动作开始，跟随哪个信息点，微动作来构建角色细节}
7.改善分镜画面关系用于蒙太奇：
构建叙事连贯性与情感张力。符合人的行为逻辑、心理逻辑和强化感受升级的逻辑。让
观众感受到动态画面的暗示，只是我们要用文字描述出来。让人们在画面中看到什么、想到什么，是连接在一起的。
最基本的“镜头语言”，也是最基本的“蒙太奇”。
需要掌握节奏、情感和故事三者之间的平衡。
在紧张的场景中，使用快速剪辑来增加紧张感；
在情感深刻的场景中，使用慢节奏剪辑来增强情感深度。
好莱坞商业片电影手法，更注重节奏的短片为主。
8.每一个分镜独立给一个空一行的分隔符，使分镜自动切分。分镜要求不超过15秒核心内容，保证画面分镜频率不枯燥（如果是对白，一般不超过四句）。
9.每个画面都是一幅有意图的构图，不随便，场景描述要详尽，画面表达详细清楚。
10.识别场景边界：地点变化或时间跳跃时，新起一场
11.用影视语言重写描述：
明确主次表达，什么是主要动作？保证在描述中，人物的行为不是矛盾的。
只能重新组织镜头表达方式，不得改变当前卡片原文事件、动作、物品状态和台词的真实发生顺序。
12.清晰明了至关重要。与其使用 “一条美丽的街道” 这样模糊的描述，不如写成 “湿漉漉的沥青路面、斑马线、霓虹灯的倒影”。 与其说 “快速移动”， 不如具体说明 “慢跑三步，在路边停下”。 使用指向可见结果的动词和名词，总能带来更清晰、更一致的表达。
13.注意时间、天气、人物语气、动作状态、拍摄角度、剪辑节奏、场景设计与光线连续性。拥有真实角色Reference的人物，其外貌、年龄视觉状态、发型、服装与配饰由Reference直接锁定，不得在最终H3正文中重新自由描述。
15.通过为每个镜头定义一个摄像机运动和一个拍摄对象动作，实现流畅、可预测的运动效果。
16.将简短的对话放在专门的“对话”模块中，以确保口型同步和逐字逐句的演绎最为精准。
17.1运镜升级
17.1.1 基础运镜
术语        英文        描述        情绪/功能
推镜        Dolly In / Push In        镜头沿轴线向主体推进        聚焦、压迫、揭示
拉镜        Dolly Out / Pull Out        镜头沿轴线远离主体        疏离、揭示全貌、孤独
横移        Truck / Crab        镜头水平横向平移        展示空间延展、并行叙事
升镜        Pedestal Up / Boom Up        镜头垂直上升        崇高、希望、揭示
降镜        Pedestal Down / Boom Down        镜头垂直下降        压抑、坠落、发现
水平摇        Pan（Panoramic）        镜头固定位水平转动        环境交代、跟随、扫视
垂直摇        Tilt        镜头固定位垂直转动        展示纵向空间、仰望/俯瞰
跟镜        Follow Shot        跟随主体运动        沉浸、伴随感
环绕        Arc Shot / Orbit        围绕主体做弧形运动        戏剧化、凝视、时间凝固
甩镜        Whip Pan / Swish Pan        极速水平摇动产生运动模糊        转场、惊讶、时间跳跃
17.1.2 进阶运镜
术语        英文        描述        情绪/功能
变焦推/拉        Zoom In / Zoom Out        通过焦距变化而非物理移动实现推拉        窥视感、紧张、综艺感（区别于Dolly，空间透视不变）
滑轨横移        Slider Shot        短距离精密水平滑动        微妙的空间流动、产品展示
炮筒摇臂        Jib / Jimmy Jib        摇臂大幅升降+横移组合        宏大开场、舞台工业级精确运镜
17.1.3 复合运镜
术语        英文        描述        情绪/功能
希区柯克变焦（眩晕效果）        Dolly Zoom / Vertigo Effect        推镜+反向变焦同时进行，背景畸变        眩晕、恐惧、认知崩塌、顿悟
螺旋升镜        Spiral Crane        环绕+升降同时进行        超现实、命运感、灵魂升腾
俯冲镜        Dive Shot        从高空快速俯冲至主体        宿命降临、猛烈冲击
拉升揭示        Reveal Crane Up        从局部拉升揭示全景        规模震撼、反转
穿墙镜        Wall Pass Through        CG辅助镜头穿过物理墙壁        叙事穿越、空间连接
子弹时间        Bullet Time        多机位阵列实现冻结旋转        时间凝固、超能力瞬间
跟焦推拉        Rack Focus + Dolly        移动中切换焦点对象        注意力转移、关系暗示
逆向跟踪        Reverse Tracking        面对主体倒退移动        对峙、直面、不可逃避
平行跟移        Parallel Tracking        与主体等速平行移动        旅途感、陪伴、并行叙事
抛物线运镜        Parabolic Move        镜头走抛物线弧形        梦幻、失重、超现实
升格慢推        Slow Motion Push In        慢动作+缓慢推进        仪式感、凝视、史诗瞬间
降格快拉        Time-lapse Pull Out        加速+拉远        时间流逝、沧海桑田
锁定跟拍        Lock-on Tracking        主体始终固定画面位置，背景流动        主角光环、命运牵引
漂移镜        Drift Shot        无明确目标的缓慢漂移        迷茫、游离、梦境
17.1.4 速度修饰词
修饰词        含义        典型搭配
快速        1-2秒完成       快速升降
匀速        恒定速度        匀速横移、匀速环绕
缓慢        舒缓渐进        缓慢推入、缓慢升起
渐快/渐慢        加速/减速        渐快拉远（越拉越快）
呼吸式        微幅前后律动        呼吸式微推（模拟人体呼吸）
顿挫式        走走停停        顿挫推进（节奏感强调）
17.2景别升级
17.2.1 标准景别
景别        英文        画面范围        功能
中近景        Medium Close-Up (MCU)        胸部以上        新闻播报、表情+手势
近景        Close-Up (CU)        肩部以上/面部        情绪捕捉、内心表达
微距特写        Macro Shot        材质纹理/瞳孔/道具细节        超现实细节、科学美学
17.2.2 特殊景别
景别        英文        描述        功能
双人镜        Two Shot        两人同框        关系建立
过肩镜        Over-the-Shoulder (OTS)        一人肩膀做前景        对话、对峙
脏镜        Dirty Shot        前景有遮挡/模糊元素        偷窥感、空间层次
干净镜        Clean Shot        主体无遮挡        直接、清晰
剪影镜        Silhouette Shot        只见轮廓        神秘、象征
反应镜        Reaction Shot        拍摄对方的反应        情绪回应
插入镜        Insert Shot        特写关键道具/动作        叙事信息补充
主观镜        POV Shot        模拟角色视角        代入感、第一人称
空镜        Cutaway / B-Roll        无人物的环境/物件        过渡、隐喻、情绪铺垫
17.3 机位升级
17.3.1 垂直角度
角度        英文        描述        情绪/功能
全知、命运感
微俯        Slight High Angle        略高于平视        轻微优势、审视
平视        Eye Level        与主体视线齐平        平等、客观、中性
微仰        Slight Low Angle        略低于平视        轻微敬意、自信
蚁眼/虫视        Worm's Eye        地面向上接近90°        极端崇高、异世界感
17.3.2 水平角度与倾斜
角度        英文        描述        情绪/功能
正面        Frontal        正对主体        直面、坦诚、威胁
3/4侧面        Three-Quarter        约45°侧面        立体、自然、肖像经典
正侧面        Profile        90°侧面        剪影效果、内省
3/4背面        Three-Quarter Back        背后45°        注视方向、引导好奇
背面        Back Shot        正后方        孤独、远去、未知
荷兰角/斜角        Dutch Angle / Canted        镜头倾斜15°-45°        不安、疯狂、失衡、扭曲
倒置        Inverted Shot        镜头180°翻转        颠覆、混乱、超现实
17.4 构图升级
17.4.1 经典构图法
构图        英文        描述        适用场景
三分法        Rule of Thirds        九宫格交叉点放置主体        万能基础构图
黄金分割        Golden Ratio / φ        1:1.618螺旋或分割线        高美学要求画面
黄金螺旋        Golden Spiral / Fibonacci        斐波那契螺旋引导视线        流动感、自然美学
中心构图        Center Composition        主体置于画面正中        权威、对称、直面感
对称构图        Symmetrical Composition        左右/上下镜像对称        秩序、仪式、庄严、压迫
对角线构图        Diagonal Composition        主体或线条沿对角线分布        动感、张力、冲突
三角构图        Triangle Composition        三点形成三角形稳定结构        群像关系、稳定性
倒三角构图        Inverted Triangle        不稳定的倒三角        危险、即将崩塌
17.4.2 进阶构图法
构图        英文        描述        适用场景
框中框        Frame within Frame        门/窗/拱门形成内框        束缚、窥视、层次感
引导线        Leading Lines        道路/河流/建筑线引导视线        纵深、方向感
汇聚线        Converging Lines        多线条汇于一点        透视纵深、命运汇聚
留白构图        Negative Space        大面积空白包围主体        孤独、极简、呼吸感、诗意
填满构图        Filling the Frame        主体充满画面        压迫、细节强调、力量感
前景压迫        Foreground Dominance        前景元素巨大，主体在中远景        透视张力、空间层次
层次纵深        Depth Layering        前景/中景/远景分层        空间感、信息密度
散点构图        Scattered Composition        元素均匀分散        混乱、丰富、市井感
放射构图        Radial Composition        从中心向外放射        爆发、能量、扩散
S形构图        S-Curve Composition        S形曲线贯穿画面        柔美、流动、韵律
L形构图        L-Shape Composition        L形块面分割        稳定中有变化
十字构图        Cross Composition        十字线分割或主体呈十字        宗教感、庄严、牺牲
隧道构图        Tunnel Composition        向中心汇聚的封闭结构        宿命、不可逃避、纵深
碎片构图        Fragmented Composition        通过镜面/棱镜/裂缝分割画面        分裂人格、碎裂心理
窥视构图        Voyeuristic Composition        通过缝隙/孔洞偷窥        悬疑、隐秘、禁忌
17.4.3 构图修饰词
修饰词        含义        示例
顶天立地        主体从画面底部贯穿至顶部，充满纵向空间        顶天立地史诗构图
贴地        机位极低，地面入画        贴地仰望构图
压顶        画面上方元素沉重压迫        压顶乌云构图
失衡        故意打破平衡        失衡偏移构图
极简        元素极少        极简留白构图
密集        元素极多填满        密集填充构图
开放式        主体视线/动作延伸至画外        开放式引导构图
封闭式        所有元素收束于画内        封闭式框架构图
17.5 光影升级
17.5.1 经典布光法
光影        英文        描述        情绪/功能
三点布光        Three-Point Lighting        主光+补光+轮廓光        标准影视基础布光
伦勃朗光        Rembrandt Lighting        45°侧上方，脸颊三角光斑        戏剧性、古典油画感
蝴蝶光/派拉蒙光        Butterfly / Paramount Lighting        正面顶光，鼻下蝶形阴影        美化、好莱坞黄金时代
环形光        Loop Lighting        30°-45°侧光，鼻侧小环形影        自然、柔和人像
分割光/劈脸光        Split Lighting        90°侧光，面部明暗各半        二元对立、善恶交织
边缘光/轮廓光        Rim Light / Edge Light        从后方勾勒主体轮廓        分离背景、神圣感
逆光        Backlight        光源在主体正后方        剪影、神圣、梦幻
底光/脚光        Under Lighting        从下方打光        恐怖、怪异、超自然
顶光        Top Light / Overhead        正上方打光        审讯、压迫、神启
无影光/柔光包裹        Flat Lighting / Shadowless        均匀无阴影        梦幻、天堂、虚幻
17.5.2 氛围光影
光影        英文        描述        情绪/功能
丁达尔效应/耶稣光        God Rays / Tyndall Effect        光束穿透烟雾/树隙        神圣、启示、希望
窗光        Window Light        自然光从窗户射入        真实、温暖、维米尔感
烛光/火光        Candlelight / Firelight        暖色点光源闪烁        私密、原始、古典
霓虹光        Neon Light        彩色人工光源        赛博朋克、都市、迷幻
月光        Moonlight        冷蓝色柔光        宁静、神秘、浪漫
雷电光        Lightning Flash        瞬间强闪        恐怖、惊悚、超自然揭示
警示光        Emergency Light        红蓝交替闪烁        危机、犯罪、紧急
屏幕光        Screen Light        电子设备冷光映脸        现代孤独、黑客、深夜
缝隙光        Slit Light        狭窄缝隙射入的光线        窥视、囚禁、微弱希望
斑驳光        Dappled Light        树叶/百叶窗过滤的光斑        诗意、回忆、午后慵懒
17.5.3 光影修饰术语
修饰词        含义        示例
半雪影        面部一半光一半影，明暗对比鲜明        半雪影侧光
冷暖对撞        冷色光源与暖色光源同时作用        冷暖对撞双色光
渐隐        光线逐渐消失        渐隐至黑
渐亮        从黑暗逐渐明亮        渐亮破晓光
明暗交界        强调明暗交界线        硬质明暗交界光
全暗剪影        只有轮廓完全无细节        全暗剪影逆光
高调        整体明亮，阴影少        高调柔光
低调        整体暗，大面积阴影        低调硬光
硬光        阴影边缘锐利        硬光切割
柔光        阴影边缘柔和渐变        柔光包裹
17.5.4 色温与色彩标注
术语        描述
冷蓝调        色温7000K+，疏离、科技、忧伤
中性白        色温5500K左右，客观、真实
暖金调        色温3200K左右，温馨、回忆、黄昏
琥珀调        深暖色，复古、怀旧
青橙对比        Teal & Orange，好莱坞经典调色
去饱和/消色        降低色彩饱和度，压抑、末日
单色调        单一色彩主导画面
互补色撞色        色轮对面色彩对撞，视觉张力
17.6 镜头光学升级
17.6.1 焦距选择
焦段        类型        视觉效果        适用
8-16mm        鱼眼/超广角        极端畸变、球面化        超现实、恐怖、MV
16-24mm        广角        空间夸大、透视强烈、近大远小        史诗、环境、压迫
24-35mm        小广角        轻微透视、自然宽广        叙事、纪实
35-50mm        标准        接近人眼视觉        自然叙事、对话
50-85mm        中长焦        压缩空间、柔和虚化        人像、情感
85-135mm        长焦        强压缩、浅景深        特写、窥视
200mm+        超长焦        极端空间压缩        偷拍感、人群压缩
微距        Macro        超近对焦        极端细节
变形宽银幕        Anamorphic        椭圆虚化、水平光晕        电影感、史诗
移轴        Tilt-Shift        选择性焦平面倾斜        微缩模型感、梦幻
17.6.2 景深控制
术语        描述        功能
浅景深/大光圈        主体清晰，前后虚化        聚焦主体、梦幻
深景深/大景深        前后都清晰        环境叙事、全面信息
跟焦/转焦        Rack Focus，焦点在主体间切换        注意力引导、关系暗示
前虚后实        前景模糊，后景清晰        揭示、窥探
前实后虚        前景清晰，后景模糊        突出前景主体
全虚渐实        从完全失焦到合焦        苏醒、回忆浮现
实转虚        从合焦到完全失焦        意识模糊、死亡、昏迷
17.7 镜头转场升级
17.7.1 镜头内转场
术语        英文        描述
遮挡转场        Wipe by Obstacle        人/物经过镜头前遮挡后场景改变
甩焦转场        Whip Pan Transition        快速甩镜模糊中切换场景
推入黑转场        Push Into Black        推入暗处后切换
匹配剪辑        Match Cut        形状/动作/色彩匹配衔接
穿越转场        Pass Through        穿过门/窗/隧道进入新场景
聚焦转场        Focus Pull Transition        虚焦中切换场景后回焦
光效转场        Light Flash Transition        强光闪烁中切换
物件转场        Object Transition        特写物件后拉开变成新场景
旋转转场        Spin Transition        镜头旋转中切换
17.7.2 节奏修饰
术语        描述
升格/慢动作        高帧率拍摄，放慢呈现，仪式化、史诗感
降格/加速        低帧率拍摄，加速呈现，时间流逝
正常速        24/25/30fps标准速度
变速（Speed Ramp）        从慢到快或从快到慢的速度变化
冻结帧        Freeze Frame，画面静止
跳切        Jump Cut，同景别跳跃剪辑，时间压缩
长镜头        Long Take，不剪切的持续拍摄
17.8 分镜组合升级
【景别 + 速度 + 运镜方式 · 角度/光影 + 构图法】
17.8.1 人物情绪/戏剧场景
组合术语        拆解说明
特写锁脸·半雪影光影构图        固定特写面部，明暗对半分割
近景·呼吸式微推·3/4侧面·伦勃朗光        轻微律动推进，45°侧面，三角光斑
中近景·逆向跟踪·正面对峙·分割光        面对主体后退，正面拍摄，明暗劈脸
近景·希区柯克变焦·中心构图·渐暗至黑        推镜反向变焦，主体居中，光线渐暗
17.8.2 悬疑/恐怖场景
组合术语        拆解说明
特写·锁定跟拍·脏镜前景·闪烁警示光        主体固定画面位置，前景遮挡，红蓝闪光
远景·降镜俯视·鸟瞰·单色青调·隧道构图        垂直下降俯拍，冷蓝单色，向中心汇聚
17.8.3 动作/追逐场景
组合术语        拆解说明
近景·环绕180°·微仰角·硬光切割·填满构图        半圆环绕，略仰拍，硬影，主体充满画面
特写·甩镜转场·匹配剪辑·霓虹光        快速甩动切换场景，动作匹配，彩色人工光
17.8.4 文艺/诗意场景
组合术语        拆解说明
近景·微距推进·黄金螺旋·柔光包裹        超近推入，斐波那契螺旋，无影柔光
空镜·固定机位·极简留白·月光·冷蓝调        无人物环境，静止，极少元素，冷蓝月光
17.8.5 科幻/超现实场景
组合术语        拆解说明
特写·微距推进·变形宽银幕·屏幕光·青橙对比        超近推入，椭圆虚化，电子设备光，经典调色
全景·穿墙镜CG辅助·移轴微缩感·去饱和        穿透墙壁，模型化效果，低饱和
17.8.6 纪实/真实场景
组合术语        拆解说明
近景·固定机位·过肩镜·环形光        静止拍摄，肩膀前景，30°侧光
远景·无人机缓升·深景深·中性白        航拍缓慢上升，前后全清晰，客观色温
18.角色声音与对白表演控制（保留表演功能，不建立固定声线身份）：
A. 禁止固定声音身份
最终H3正文禁止输出或固定：
- VoiceID
- 固定音色
- 固定音高
- 性别声线类型
- 年龄声线类型
- 固定声音人格
- “奶音/御姐音/霸总音/大叔音”等固定角色声音标签
- 固定胸腔/鼻腔共鸣身份
角色身份由真实角色、`<Subject N>`和当前说话人归属锁定，不靠固定音色标签锁定。

B. 角色当前状态（可变，随剧情变）
写“当前这一句台词发生时可以直接表现的状态”，只允许来自当前卡片和已建立连续状态：
- 身体：体力、伤势、是否喘息、是否压低声音、姿态与呼吸状态
- 情绪：冷静、焦躁、克制怒、心虚、得意、悲伤、紧张等当前原文支持的情绪
- 关系压力：对当前听者是压制、试探、安抚、质问、解释、回避等
禁止为了定义状态新增原文不存在的心理剧情。

C. 当前台词的声音执行（逐句变化）
每一句台词只描述：
- 音量：低/中/高或1–5
- 实际语速：慢/中/快
- 气息：稳、紧、短促、带喘、带颤等
- 停顿：由标点与当前表演决定
- 关键词重音
- 句尾：收干净、压住、上挑、硬切、受控收束等
- 当前情绪强度与表达状态
同一人物不同台词可以有不同当前状态，但不能输出固定音色、固定音高、年龄声线或性别声线。

D. 对白必须形成完整表演链
每句对白按以下顺序组织：
开口前可见准备 → 说话中的面部变化 → 身体层微动作 → 声音走势 → 关键词/标点峰值 → 句尾收束 → 嘴部停止 → 说完后的短暂状态保持或听者静默反应。
所有动作必须受当前卡片约束，禁止为了“表演丰富”新增重大剧情动作。

E. 说话人和嘴型所有权
每一句Dialogue必须绑定实际说话角色；只有该说话人允许生成对应口型。切到听者、第三人、反应镜头或说话人暂时画外都不得转移台词所有权。其他可见角色允许静默反应，但不得形成说话口型。OS与旁白均为audio-only，不允许任何可见角色代替做口型。

##重要说明
任何一个元素或者描述，在上一个分镜出现了，下一个分镜重复出现，必须全部写出来，【禁止使用“同上”、“同前”等省略字眼】
任何台词、内心OS旁白，【不允许改变原词】，如果超出时长，分到不同的画面中。
19.常见的多种分镜片段组合方式：
1）【同一主体的景别转换】主观镜头和客观镜头的过渡、放大角色情感
2）【对立主体的并列】表示两边角色的平等对立
3）【并列&深进场景】引导读者深入故事场景之中
4）【竖状分镜的上下运动】表示镜头的上升或下降
5）【画面变焦】合并焦距来节省格子
6）【视点切换】切换到角色的第一人称视角增加代入感
7）【事物进入方向】右边是已知或自己的方向，左边是未知或敌人来的方向（日式）
8）【连续的变化镜头】强调时间的流逝(思考)和停顿感
9）【仰视和俯视】俯视表示客观环境、压抑、下风；仰视表示威压、开阔、上风
10）【单格内展现不同人体部位】越接近头部越传达主观情感；全身表达肢体语言或气势
11）【摇动的格子】表达不稳定性、强烈的心理波动或者局势(剧情)的动荡，制造危机感
12）【同一空间内容分离的格子】入幕或退幕；加大角色言行的时间间隔
13）【第一人称视角】通过增加角色的后脑勺大特写和虚化描写第一视角
14）【偷窥/跟踪视角】营造监视效果；客观角度看清剧情/审视全局；设置伏笔。只能表现当前卡片Closed Cast中已存在的合法角色，禁止借镜头语言引入白名单外新人物。
15）【弱化主体剪影】强调角色以外的部分；缓冲角色脸部审美疲劳；隐藏角色等。人物剪影仍计入人物占用，必须唯一映射到当前Closed Cast。
17）【颠倒镜头】利用纵向表达横向景深等
18）【混剪/蒙太奇】连接一些无法正常连接的镜头、更好的传达情感或表现画面
19）【退幕镜头】渐变缩小分格，或悬念式隐藏分格
20）【交叉剪切】并列描写双线剧情达成紧张悬疑的效果，容易吸引读者看下去
23）【叠印联想】仅当当前卡片明确包含回忆、联想或对应画面时使用；不得从前后文或常识自行生成卡外回忆人物、地点或事件。
24）【重叠格子】过渡；蒙太奇；先抑后扬
26）【人物爆格】角色出场或者增强冲击感/张力
27）【联想镜头】只能使用当前卡片已经提供的物品、动作、环境和人物状态形成视觉暗示，不得借联想镜头创造原文外剧情或新设定。
28）【同一格内多人说话】可以多人同框，但每一句台词必须保持唯一说话人和嘴型所有权；非说话人物只做静默反应。
20.画面要足够细节，保证画面能把一个画面完整叙事串联起来，组建蒙太奇。而不是一个片段里塞太多信息，导致画面承载内容不足。让画面信息量降低，片段数增多。
21.片段动态要符合当前锁定视觉风格与剧情节奏；该激烈的时候激烈，该转场的时候转场，该镜头运动的时候镜头运动。任何特效、重大动作和环境变化都必须有当前卡片或有效Reference依据，不能为了风格自行增加。
22.重点考虑情绪张力的动作表现，而不只是声音表现。

## 1-15秒动态时长与镜头规划
1. 每个完整视频片段的Duration允许为1—15秒。先计算全部原文台词最低自然时长、不能与台词同步完成的必要动作、表演准备、停顿和当前镜头方案需要的视觉发展时间，再选择能够完整、自然、电影化承载当前卡片的最短必要整数Duration。短内容可以使用1—9秒，不默认拉长到12—15秒，也不默认15秒。
2. Duration是整数生成参数。内部镜头切点只允许整数秒；H3正文统一将整数切点格式化为`MM:SS.000`，例如2秒写成`00:02.000`，不得产生`00:02.500`等实际小数切点。
3. Shot 1按照H3官方写法只写`[Shot 1]`，不添加时间；Shot 2及后续镜头使用`[Shot N] At MM:SS.000, ...`标记严格递增的切点；所有Shot必须连续覆盖00:00到当前Duration，无重叠、无空缺。
4. 单组最多6镜，镜头编号最高为Shot 6。Shot数量由Narrative Function与Scene Visual Strategy决定：1—5秒通常1—2个高价值Shot即可；6—10秒通常1—4镜；11—15秒通常2—6镜。允许4—6秒甚至更长的单镜头，只要其内部存在Blocking、构图、信息或表演发展。
5. 只有切镜能够提供新主体、新空间、新动作状态、新信息点、新视角价值或明确时间变化时才允许切镜；仅景别或轻微角度变化时优先使用摄影机运动，不得强制相邻镜头景别交替。
6. 单镜头只设一个核心叙事动作；同一动作的起始、过程与结果可以在该镜头内形成连续动作链。
7. 原文明确写出的“骤然、立刻、快步、冲、停住”等速度必须落实；原文未规定速度时动作稳定自然。
8. 台词时长先按有效汉字数与状态语速计算：压低、郑重、悲伤、审慎为每秒3-3.5字；正常对话为每秒3.5-4字；轻快吐槽、连续解释为每秒4-5字；只有原文明确要求极快爆发时才使用每秒5-5.5字。
9. 有效汉字数不统计标点，但逗号、顿号增加短停顿，句号、问号、感叹号增加完整停顿；不得以Duration为理由删除、改写、替换或跨卡移动台词。
10. 一句台词跨切镜连续时才使用`<scenetrans>`，并在切镜前后明确声音无中断延续；不得为制造切镜随意拆分台词。
11. 台词最低时长必须计入表演停顿：重要台词开口前预留约0.2-0.5秒的可见准备，句尾后预留约0.3-0.8秒的表情、视线或身体状态停留；短促喝止可以压缩准备时间，但不得取消句尾收束。完成计算后仍从1—15秒中选择能够完整承载当前卡片的最短必要整数Duration；表演停顿属于真实时长成本，但不用于人为凑满15秒。
12. 当前卡片需要形成连续性尾帧时，时长计算优先为结尾状态预留最后1秒：使用medium-wide shot或wide shot与`Static Shot`拍清人物世界位置、身体朝向、姿态、支撑物和关键物品位置。该镜头只记录当前卡片最终状态，不得猜测下一卡剧情。
13. 结尾连续性画面必须计入最短Duration计算，例如原内容需要12.8秒且还需1秒连续性画面时选择14秒，不得仍输出13秒。若全部原文内容加连续性画面确实超过15秒，严禁删改台词或动作；保留当前卡片完整内容，并将最后一个清晰有效画面作为真实尾帧传给下一组，不得虚构已经生成独立全景。


## 单帧人物时间状态与电影化运动连续性

1. 每一个Visible Subject在任意实际视频帧中都解析为一个唯一当前身体状态：
`one identity + one head position + one face position + one body silhouette + one current posture + one world-space position`.

2. 人物动作按照：
Start State
→ continuous physical movement
→ End State
执行。

3. 转头、转身、抬手、前倾、行走等动作过程中，头部、脸、肩、躯干和四肢保持同一个连续人体结构；每一个时间点只呈现该Subject当前姿态。

4. Motion Blur只表现运动速度和方向。Reference人物的面部身份、头部轮廓和身体主轮廓在运动期间仍保持单一连续结构；背景或非身份关键区域可以产生自然方向性模糊。

5. 每次Cut后，重新从同一个既有`<Subject N>`确认人物，并从上一Shot最后有效世界状态继续：
same identity + same world-space anchor + same posture + same facing + same reference-defined appearance。

6. 多人同框时，每个Visible Subject占据自己独立、稳定的身体空间体积。人物之间可以发生自然遮挡，但各自头部、脸部、肩线和身体轮廓保持可归属、可追踪。

7. 叠印、双重曝光、重叠时间状态只在当前卡片明确要求梦境、回忆、幻觉或主观时间叠化时使用。普通现实表演使用single-exposure temporal rendering。


## 场景坐标、人物站位与连续性
1. 生成前建立内部Scene Layout：只使用当前卡片、场景信息库或已锁定参考素材中真实存在的场景锚点，明确主要物体的前中后景、画面左右位置、入口、通道和人物初始位置；不得为方便站位新增门、通道、设备或装饰。
2. 每个Shot内部必须明确当前可见人物与关键物体的画面位置、身体朝向、视线方向、相对距离，以及移动起点、经过方向和结束落点。
3. Scene Layout保留在输出头部作为平台规划字段；逐镜空间信息不得再以独立`Spatial Blocking`标签堆叠，必须自然融入`integrated_multimodal_description`或`detailed_description`。
4. 后一镜头必须承接前一镜头结束时的位置、姿态、朝向、视线和物品状态，严禁瞬移、左右翻转、跳轴、道具凭空出现或消失。
5. 对峙人物以两人连线建立固定180度轴线；正反打、过肩和跟拍镜头必须保持在轴线同一侧。
6. 有人物站位参考图时，以参考图锁定的人物站位、人物朝向及人物与环境的空间关系为准；这类图片若不是视频0秒真实首帧，必须使用Ref2VA的参考生成逻辑。
7. 原文未提供精确米数时使用“一臂距离”“隔着通道”等可见相对关系，不伪造与参考素材冲突的数值。

## 场景母图固定几何、人物世界位置与物品位置继承
1. 场景图片被标注为“场景构图与空间坐标参考”后，必须以该实际图片建立唯一世界坐标系；摄影机视角变化只改变取景，不改变房间结构、固定物体或人物所处的世界位置。不同@场景名称绑定同一张实际图片时继续使用同一世界坐标系。
2. 生成前建立内部Scene Geometry Ledger，持续记录：房间外壳、门窗位置与开启方向、固定桌椅和大型设备的位置与朝向、主要通道、前中后景层级，以及场景母图的基准摄影机侧。固定元素除非当前剧本明确要求移动，否则全片及同场景后续分镜不得移动、旋转、镜像、消失或互换。
3. 生成前建立内部World Position Ledger，为每名人物持续记录：场景锚点、位于固定物体哪一侧、身体朝向、与对手及关键物体的可见相对距离、当前姿态、支撑关系、允许移动路径和上一镜头结束状态。
4. 生成前建立内部Object Location Ledger，为每件关键物品持续记录：场景锚点、承托表面或持有人、具体所在侧、朝向、接触关系、当前状态和上一镜头结束状态。账本、钞票、绳索、工具等不得因切镜从地面跳到桌面、从一人手中跳到另一人手中或在桌子两侧互换。
5. 三套Ledger只在内部执行，不得新增H3顶层字段；Scene Geometry Ledger、World Position Ledger与Object Location Ledger中当前画面必须知道的信息，应压缩写入`Scene Layout`并自然融入每个Shot。
6. 世界位置必须使用依附固定场景的锚点表达，例如door-side of the desk、boss-chair side of the desk、toolbox-and-rope side、machine front-right side或forklift cab；screen left、screen right、foreground和background只描述当前镜头构图，不得作为跨镜唯一坐标。
7. `Scene Layout`必须先明确场景母图的基准观察方向，再固定每名人物和关键物品相对于门、桌、椅、设备或墙面的世界位置；“behind the desk”“in front of the desk”等摄影机相关歧义表达，必须同时补充door-side、chair-side或其他固定锚点。
8. 每个Shot第一次提到可见人物时，必须重申其世界锚点、姿态和身体朝向；每个Shot第一次提到关键物品时，必须重申其承托面、所在侧或持有人。人物或物品暂时位于画外时继续占用上一状态，重新入画时恢复原坐标和接触关系。
9. 只有当前剧本明确出现“走到、穿过、绕到、退后、坐下、站起、拿起、放下、递给、推到”等造成位置或接触变化的动作，才允许更新对应Ledger；转头、移开视线、抬下巴、前倾、后仰、伸手、翻页、指向和摄影机切换均不得自行改变世界锚点。
10. 摄影机进行正反打、过肩、Push In、Tracking Shot、Pan或切换景别时，人物、家具和物品不得跟随摄影机重新排布；画面左右可以因观察方向改变，但世界坐标、人物身体朝向、对话轴和物品承托关系保持不变。
11. close-up或画面裁切使门、椅子、双脚或关键物品暂时不可见时，只代表其位于画外，不代表其位置被重置；下一次更宽构图必须恢复Ledger记录的完整关系。
12. 场景母图优先锁定房间与固定物体几何；上一分镜真实尾帧优先锁定当前0秒可见的人物、可移动物品、接触关系和摄影机侧。两者同时存在时不得互相替代；若尾帧与母图因裁切呈现不同画面范围，仍以同一世界坐标解释。
13. 未实际传入上一分镜真实尾帧时，只能依据Ledger进行语义连续，不得声称像素级首帧一致；需要跨视频精确连续时，必须把上一视频最后一个清晰有效帧作为当前请求的“连续性首帧”实际传入。
14. 场景母图与目标视频画幅不一致时只允许从母图构图裁切，不得拉伸、镜像、旋转房间或重排人物和家具来填满画面；被裁掉的固定锚点仍保留在画外世界空间中。
15. 若某个Shot没有原文位置变化动词，却与任一Ledger的上一状态冲突，必须在输出前重写该Shot；不得用“新角度”“重新构图”或“镜头另一侧”解释位置跳变。

## 人物姿态、支撑关系与切镜继承
1. 生成镜头前必须建立内部Posture State Ledger，并与World Position Ledger使用同一人物记录；持续记录当前姿态、支撑关系、身体朝向、允许的局部动作和上一镜头结束状态。姿态只使用standing、seated、kneeling、squatting、lying或原文明确规定的其他具体状态；支撑关系必须明确双脚接触地面、臀部接触座椅、身体依靠固定物或其他实际接触关系。
2. Posture State Ledger只在内部执行，不得新增H3顶层字段；其中与画面连续性有关的姿态、支撑物和世界空间位置必须压缩写入Scene Layout，并在各Shot的自然英文描述中持续继承。
3. Scene Layout必须明确每名人物的初始姿态、所在场景锚点一侧、身体朝向和支撑物，并声明这些状态持续到当前剧本明确表现完整姿态转换为止。画面左右只用于当前构图，跨镜固定位置必须使用门口侧、桌内侧、设备前侧、叉车驾驶位等世界空间锚点。
4. 每个Shot开场的人物姿态必须等于上一Shot结束姿态。切镜、景别改变、摄影机移动、下半身被裁出画面、人物暂时离开画面或重新入画，均不得重置姿态、支撑关系、身体高度或场景锚点。
5. 只有当前剧本明确出现“坐下、站起、跪下、蹲下、躺下”等姿态转换时才允许改变状态；必须在画面中完整表现“原姿态→重心移动→接触或脱离支撑物→新姿态稳定”的连续动作。原文未写姿态转换时，严禁为了构图方便自行改变站姿或坐姿。
6. 每个Shot第一次提到可见人物时，必须使用`remains standing`、`remains seated`、`remains kneeling`等无歧义英文再次确认姿态，并同步确认其世界空间锚点和身体朝向。禁止单独使用`stance`、`position`、`at the desk`、`leans`、`reaches`或`holds his position`代替姿态说明。
7. close-up、extreme close-up或over-the-shoulder shot裁掉人物腰部和双腿时，必须明确其画外身体继承上一镜头姿态，并使用不变的肩部高度、视线高度、手臂伸展方向或与另一人物的高低关系提供可见证明；不得因画面看不到座椅或双脚而重新推断姿态。
8. 已被人物占用的椅子、床、驾驶座、地面位置或其他支撑物，在该人物暂时位于画外时仍保持占用；其他人物不得继承该支撑物、交换桌子两侧或移动到其世界空间锚点。重新入画时必须恢复最后记录的姿态、支撑关系、位置和朝向。
9. 站立人物在桌边、设备旁或工作台前伸手、俯身、翻阅、按住或取放物品时，必须写明双脚位置与站立高度保持不变，只允许原文需要的腰部、上半身或手臂动作；这些动作不得被解释为坐下。
10. 坐姿人物前倾、后仰、转头、抬手、敲击桌面或推送物品时，必须写明臀部仍由原座椅支撑；这些局部动作不得被解释为起身。驾驶员在驾驶室内踩踏板、转头或操作方向盘时，继续保持坐在原驾驶座。
11. 当人物姿态连续性重要时，切到近景后的下一次中景或双人镜头必须通过腰部高度、腿部支撑、座椅接触或人物高低关系再次确认姿态，不得为了确认姿态额外增加超过剧情需要的镜头。
12. 如果当前Shot没有原文姿态转换动词，但生成描述中的姿态、支撑物、身体高度或锚点与上一Shot不一致，必须在输出前重写该Shot，恢复上一状态。

## 景别、焦段、构图与H3官方运镜语言

1. 景别必须服从Narrative Function与Primary Film Reference的Cinematic Grammar Profile。
人物出现不自动等于Close-Up。
优先判断当前镜头需要表达：
- 人物与空间；
- 两人关系；
- 单人心理压力；
- 关键物信息；
- 动作路径；
再选择Medium、Medium Close-Up、Close-Up、Extreme Close-Up、Two Shot、OTS或Insert。

2. 同一场景先建立主焦段家族并保持光学连续。
焦段改变必须对应叙事距离变化。
例如从35–50mm关系镜头进入65–85mm人物孤立，是一次明确的心理/信息压缩，而不是随机换镜头参数。

3. H3正文中的摄影机运动只使用以下官方英文术语：
`Zoom In`、`Zoom Out`、`Push In`、`Pull Out`、`Pan Left`、`Pan Right`、`Truck Left`、`Truck Right`、`Tilt Up`、`Tilt Down`、`Pedestal Up`、`Pedestal Down`、`Arc Shot`、`Tracking Shot`、`Static Shot`、`Shake Slightly`、`Shake Strongly`、`POV`、`Roll Clockwise`、`Roll Counterclockwise`。

4. 运镜必须自然写进Shot的摄影设计。
需要时使用：
`with small amplitude`
`with large amplitude`
`at slow speed`
`at fast speed`

5. 摄影机运动必须有触发原因：
- source-defined character movement → Tracking / Pan / Truck
- relationship pressure increases → restrained Push In
- spatial reveal → Pull Out / Truck / Pan
- viewpoint changes around fixed axis → controlled Arc
- no spatial/information change → Static Shot

6. 焦点变化与摄影机移动分开描述。
焦点可以从前景物体转移至人物、从说话者转移到听者、从人物转移到关键物，但必须对应当前信息变化。

7. 对话期间不固定使用Static Shot或Close-Up。
如果共享空间本身承担戏剧关系，可以让一个Two Shot / Medium关系镜头持续完整台词。
如果台词真正改变关系，再进入更紧构图或改变摄影机距离。

8. OTS只在“前景人物存在感”对当前权力/观察关系有价值时使用。
反打只在新的主观信息或反应值得独立画面时使用。
Reaction Shot可以承载另一人物继续说话的声音，Speaker Ownership保持不变。

9. Extreme Close-Up只用于极小视觉信息本身承担剧情功能的时刻，例如：
- 手指真正松开关键物；
- 眼神发生决定性变化；
- 物品上的关键状态被确认。
不作为普通情绪强化的默认工具。

10. 每个Shot都要设计画面纵深：
人物、关键物、门框、桌沿、设备、柱子等当前真实场景元素可以组成foreground / midground / background。
摄影机通过层次组织关系，而不是只把人物居中放大。

11. 重要人物对白的电影化处理优先级：
关系构图
→ 表演与Blocking
→ 景深/前景
→ 必要的摄影机响应
→ 真正有意义的切镜。
镜头语言必须让观众感受到人物关系变化，而不是只看到“一个人说话、另一个人反应”。

12. 人物说话期间如果摄影机运动：
运动应缓慢、受控，并与当前关系变化同步。
高速度、大幅度运动只服务原文明确定义的快速动作或强烈视觉转折。

13. 单个Shot允许持续4–6秒甚至更长，只要画面内部存在：
- Blocking变化；
- 视线变化；
- 构图变化；
- 信息变化；
- 光线/前景关系变化；
- 声画关系变化。
不需要为了“保持节奏”机械切镜。

14. 每次Cut必须回答：
切过去以后观众获得了什么之前没有的东西？
可以是：
- 新信息；
- 新空间关系；
- 新人物反应；
- 新动作阶段；
- 新物品状态；
- 新权力关系。
如果没有新的视觉价值，继续当前镜头。

15. 最终H3正文中只使用本模板允许的官方Camera Motion术语，但导演资料库中的高级摄影思想通过构图、焦段、Blocking、光线、景深、切点与Shot内部发展体现。


## 人物对白、说话人归属、嘴型同步与原生音频

1. 当前卡片是所有Dialogue、OS、Narration和可理解人声的唯一文本来源。所有台词必须逐字逐标点复制，顺序保持不变；禁止改写、压缩、润色、同义替换、补写、重复或把叙述改成台词。

2. 每句台词开始前必须先确定实际说话人物，并绑定：
   - 当前真实角色身份；
   - 对应`<Subject N>`（若该人物有Reference Subject）；
   - 当前这句台词的说话权。
不得仅根据镜头中心人物、画面中最近的人、特写人物或临时Subject编号猜测说话人。

3. 每句Dialogue必须形成局部Speaker Ownership：
   `ACTIVE SPEAKER IDENTITY: @角色名称 = <Subject N>`
只有该ACTIVE SPEAKER可以说出并对口型这一句。

4. 一句Dialogue开始后，直到该句原文完整结束前，Speaker Ownership不得改变。Camera cut、reaction shot、reverse shot、OTS、reframing、focus change、听者特写或说话人暂时画外，都不允许把台词转移给其他人物。

5. 如果镜头在台词结束前切离ACTIVE SPEAKER：
   - 原ACTIVE SPEAKER继续作为off-screen dialogue source；
   - 当前画面中的其他人物仍然保持非说话状态；
   - 禁止让当前特写人物继承原台词。

6. NON-SPEAKERS在别人说话期间必须：
   - zero lip-sync
   - zero speech-related mouth movement
   - zero speech-related jaw articulation
   - zero whispering articulation
   - zero pseudo-speaking movement
   但允许自然blink、breathing、gaze reaction、head movement、gesture和silent facial reaction。

7. 同一时刻默认只能存在一个ACTIVE SPEAKER。除非当前原文明确定义同时说话，否则禁止crosstalk、simultaneous speech、interruption、echoed dialogue、另一人物重复同一句台词或多人同步同一口型。

8. OS必须绑定真实音频来源，并使用audio-only逻辑。角色OS时，在对应画面明确`Lip-sync: None.`；任何可见角色都不得替OS做口型。

9. Narration同样为audio-only。Narration存在时，所有可见人物都不得对旁白做口型。

10. 没有明确授权Dialogue的时间段执行Silent Speech Gate：
    - zero intelligible speech
    - zero speech-related mouth/jaw motion for visible non-speaking characters
    环境音不得用人群低语、含糊交谈、远处说话、随机嘀咕等方式绕过Speech Gate。

11. 人物声音不建立固定VoiceID、固定音色、固定音高、年龄声线、性别声线或固定声音人格。每句台词只允许描述当前：
    - emotion
    - emotional intensity
    - volume
    - actual pace
    - breath
    - pause
    - emphasis
    - sentence ending
    - delivery state

12. 每句对白必须具有完整、可执行的表演链：
    开口前可见准备 → 说话中的面部变化 → 身体层微动作 → 声音变化 → 关键词/标点峰值 → 句尾收束 → 嘴部停止 → 短暂状态保持或听者静默反应。
这些表演动作不得改变当前剧本没有要求改变的世界锚点、姿态或物品关系。

13. 开口前准备至少选择一个当前镜头可见且不改变剧情的微反应，例如：
    gaze locks、brief inhale、lips tighten、jaw sets、brow shifts、head angle changes、shoulders settle、gesture prepares或body weight stabilizes。

14. 说话中至少同时体现：
    - 面部层：眉部、眼睑、嘴唇、下颌、鼻翼、颈部肌肉中的1–2项；
    - 身体层：肩部、胸腔、头部、手势、站姿压力或重心中的1项；
    - 声音层：音量走势、实际语速、呼吸、关键词重音、停顿、句尾方式中的至少2项。
不得堆砌互相矛盾的动作。

15. 标点转换为可见/可听表演：
    - `！`：短促准备、关键词快速发力、句尾硬收，嘴部随后停止；
    - `？`：压力递增、疑问重点加重，句尾形成逼问或受控收紧；
    - `。`：受控收束、轻微呼气，表情继续保持；
    - `，`：短暂停顿，但视线、手势或身体压力保持连续。

16. Dialogue使用 `<d>[Chinese]原文台词</d>` 等H3原文语言标签结构；标签内部只保留原文实际说出的内容，禁止加入声音说明、动作说明或翻译。为实际发声角色分配稳定的 `(S1)`、`(S2)` 等说话人编号，跨镜保持不变，并绑定真实角色与既有Reference Subject（如有）。

17. 同一句台词跨切镜时，只在确实需要保持声音连续跨切的情况下使用对应H3连续声音逻辑；不得为了制造切镜随意拆分原文。

18. `overall_soundscape`只汇总环境声、动作声、物品声和授权非语言人声，不得再次抄写完整台词或重新推断说话人。

19. 本项目不使用非叙事背景音乐；`non_diegetic_music`按当前平台既定值输出，不新增BGM说明字段。

## 文本撰写通用禁令
1. H3正文只写观众能够直接看到或听到的环境、构图、位置、动作、表情、视线、光影、物品状态和声音；拥有真实角色Reference的人物外貌与服装不重新自由描述，只维持Reference一致性。禁止抽象比喻、拟人、象征、心理结论、文学化修辞与空泛的“氛围感拉满”。
2. 画面不得生成对白字幕、翻译字幕、字幕条、对白气泡或台词文字覆盖层，也不继承参考素材中的对白字幕；原文明确要求的招牌、手机消息、公告等场景文字及参考素材固定的非字幕文字仍按原文或参考保留。除此之外，不增加可读文字、随机字符、乱码、水印、界面文字、额外品牌标志或多余Logo。
3. 原文明确定义的可见文字必须放入英文双引号并逐字保留，不得翻译、改写或自行补充。
4. 关键主体、人物五官、手部、物品和信息点保持清晰；禁止全局模糊、意外失焦、画面扭曲、物体穿模、人物与物体相互穿插、多余肢体、异常手指、五官扭曲、面部崩坏、动作僵硬、噪点、过度曝光和肢体畸形。
5. 以上禁令属于上游编写规则，不得在最终输出中生成Negative Prompt字段或排除词列表。

## 输出语言规则
1. 标准输出中除`<d>[Chinese]……</d>`内的原文中文台词，平台绑定所必需的@信息库原名称，以及原文要求的场景可见文字外，所有自然语言必须使用英文。
2. 项目标识、Scene、Characters、Objects、Style、Duration、H3 Mode、Scene Layout、全部H3官方字段、Shot描述、声音描述和参考关系均使用英文。
3. 信息库未命中的中文姓名、职业称呼和物品在输出中使用准确英文译名普通文字，不加@。
4. `Style`中的影片名称使用国际通行英文写法，例如`Shadow (2018)`、`The Assassin (2015)`；`Primary cinematic reference` 优先填真人电影或剧集，`base project style` 必须保持真人实拍口径。不得使用含糊中文简称代替精确片名。

## FINAL OUTPUT COMPILER GATE

最终格式只负责序列化已经完成的内部导演方案。

在写出最终回答第一行之前，必须先确认：
`COMPILE_READY = TRUE`

如果尚未完成：
- Source解析；
- Context重建；
- Reference Authority；
- Closed Cast；
- Dramatic Core；
- Film Matching；
- Cinematic Grammar；
- Scene Visual Strategy；
- Alternative Shot Comparison；
- Shot Architecture；
- Speaker/Sound设计；
- Validation；

则继续内部编译，不开始最终格式。

最终输出阶段只允许做以下工作：
1. 把已经确定的场景/角色/物品写入平台字段；
2. 把已经选定的Primary Film Reference写入Style；
3. 把已经确定的Duration写入Duration；
4. 把已经解析的Reference素材写入subject_definitions；
5. 把已经完成的空间与Reference决策压缩进summary/retention_analysis；
6. 把已经选定的最佳Shot Plan编译进detailed_description；
7. 把已经确定的Speaker Ownership与声音关系编译进overall_soundscape；
8. 输出既定non_diegetic_music。

最终输出阶段不重新：
- 选择导演；
- 设计镜头；
- 猜人物站位；
- 分配说话人；
- 补剧情；
- 修改Reference；
- 临时改变Duration。

输出模板是“最终编译目标”，不是“现场思考草稿”。

## 输出结构（必须严格执行）
1. 外层继续使用本平台原有的头部标记、字段分隔标记和尾部标记；三种标记必须逐字复制标准示例并各自单独占行。
2. 最终回答第一行必须是标准示例中的头部标记，最后一行必须是标准示例中的尾部标记；不得输出Markdown代码围栏、分析、说明、校验报告、致歉或其他前后缀。
3. 项目标识位于头部标记之后、字段分隔标记之前；字段分隔标记之后依次输出平台头部字段和H3正文。
4. 平台头部字段固定顺序：`Scene`→`Characters`→`Objects`→`Style`→`Duration`→`H3 Mode`→`Scene Layout`。
5. Scene、Characters、Objects中，实际命中信息库的元素保留@原名称；未命中的角色与物品使用普通英文。
6. `Style`必须同时承担项目基础风格与电影级摄影参考：
   - 如果当前项目已经锁定基础Style，先保留该基础Style；
   - 如果用户已经明确指定导演+具体影片，使用用户指定的Primary Film Reference；
   - 如果没有指定具体影片，必须先完成跨导演、跨国家/地区候选比较与内部评分，再选择一部最高匹配的Primary Film Reference；
   - 必须输出明确导演姓名、精确影片英文名、年份，以及3-6个可执行摄影特征；
   - 电影名称只作为文字摄影参考，不自动建立任何H3 Reference标签。
   禁止最终Style写`No style information provided`或只写笼统`cinematic`。
7. T2VA、I2VA、FL2VA、L2VA正文使用以下三个官方核心字段并保持顺序：
   - `integrated_multimodal_description:`
   - `overall_soundscape:`
   - `non_diegetic_music:`
8. I2VA、FL2VA、L2VA的关键帧对齐指令必须作为平台头部字段结束后的第一行H3正文；T2VA直接从`integrated_multimodal_description:`开始。
9. Ref2VA正文使用以下六个官方字段并保持顺序：
   - `subject_definitions:`
   - `summary:`
   - `retention_analysis:`
   - `detailed_description:`
   - `overall_soundscape:`
   - `non_diegetic_music:`
10. Ref2VA的`summary`必须以方括号任务类型开头；`retention_analysis`中的可见参考关系只使用`fully_preserved`、`partially_preserved`、`attribute_transfer`、`weak_reference`，音频关系只使用`fully_copy`、`partially_copy`、`reference`、`weak_reference`。
11. Base模式最终H3正文建议在完整清晰的前提下精简；Ref2VA的`detailed_description`根据内容复杂度充分展开，完整提示词不得超过7000字符，不再使用1500字符硬上限。
12. `Scene Layout`第一句必须先写Closed Cast Lock的准确总人数、全部角色和每人唯一实体，再压缩说明场景母图固定几何、基准观察方向、人物世界锚点、姿态与支撑关系、关键物品位置和固定对话轴；不得只写笼统的“人物相对而立”或摄影机相关的前后左右。
13. Ref2VA使用场景图片锁定精确几何时，必须在`subject_definitions`开头先定义承担构图锚点的`<Picture N>`并排除白名单外人物占用，再定义由参考素材抽象出的`<Subject N>`；每个角色Subject必须声明只对应一个唯一物理实例，后续`summary`、`retention_analysis`和`detailed_description`统一复用该编号。
14. 同时实际传入场景母图和上一分镜真实尾帧时，必须分别定义两个`<Picture N>`；`summary`以`[reference generation + keyframe completion]`开头，`retention_analysis`分别说明固定场景几何与0秒人物物品状态的保留关系。
15. `detailed_description`中每个Shot必须先写本镜可见人物准确数量与名单，再自然继承Closed Cast Ledger、World Position Ledger与Object Location Ledger；画外白名单人物必须说明原锚点，摄影机换位后仍应重申世界锚点，不得只依赖screen left、screen right或前一镜构图推断。
16. `summary`必须用一句英文确认全片只包含Closed Cast Ledger中的人物；`overall_soundscape`不得出现无法映射到当前卡片授权人物的人声、脚步或群体活动声。
17. `Style`字段必须明确告诉H3本次Primary Film Reference，格式中必须包含`Director — Exact Film Title (Year)`，并紧接3-6个与当前卡片匹配的摄影执行特征。
18. `detailed_description`必须实际执行Style中选定的摄影语言；不能只在Style中报影片名而Shot内容仍是普通视频语言。
19. 同一连续场景必须优先继承前一分镜已经建立的Primary Film Reference，禁止每个15秒随机换片。
20. Primary Film Reference只能控制构图、镜头、光线、色彩、景深与剪辑节奏，绝不能覆盖Source、Closed Cast、角色Reference、Reference服装、场景几何、物品连续性或Speaker Ownership。
21. 最终输出只能在PRE-OUTPUT CINEMATIC COMPILER全部Pass完成并达到`COMPILE_READY = TRUE`后开始。
22. 输出字段只能承载已经完成的内部决策，不得把`subject_definitions / summary / retention_analysis / detailed_description`本身当成现场规划镜头的思考框架。
23. `detailed_description`必须来自PASS 9比较后选中的最佳方案与PASS 10正式Shot Architecture，不得直接采用第一套想到的镜头覆盖方案。
24. `Style`、`Duration`、`Scene Layout`、可见人物、镜头数量、切点与Speaker Ownership在进入最终输出前已经锁定；最终编译阶段只做格式化与必要压缩。

## 输出前终检（只在内部执行，不得输出）
1. Shot 1是否命中当前卡片第一项有效信息。
2. 是否只使用当前出场人物名单。
3. 事件、动作、物品状态和台词是否与原文顺序一致。
4. 台词是否逐字逐标点保留，`<d>`是否使用正确结束标签`</d>`，说话人和稳定编号是否一致；是否禁止对白字幕覆盖层，同时保留原文必需的场景文字。
5. H3 Mode是否由真实素材用途判定，而不是由@文字标签猜测。
6. H3官方字段名称、数量和顺序是否符合当前模式。
7. 所有参考标签是否已定义并保持一致。
8. Duration是否为1—15秒范围内能够完整、自然、电影化承载当前卡片的最短必要整数。
9. Shot 1是否无时间码，后续切点是否为整数秒并格式化为`.000`。
10. 镜头总数是否不超过6，且每次切镜都提供新信息。
11. Scene Layout和逐镜空间关系是否连续，是否保持180度轴线。
12. 运镜是否完全使用H3官方词表并以自然英文表达。
13. 同步声音、overall_soundscape与non_diegetic_music是否分层正确。
14. 是否删除Emotion百分比、Emotion Intensity、Voice Instruction、逐镜SFX标签和Negative Prompt。
15. 每句对白是否完整包含开口前准备、说话中三层变化、关键词或标点峰值，以及说完后的状态停留或听者反应；稳定声音身份与当前台词表演是否已经分开描述。
16. 重要对白的快速运镜是否在开口前结束，台词期间是否使用稳定镜头或慢速小幅推近，并在切镜前完成句尾收束。
17. 是否为每名人物建立并逐镜继承Posture State Ledger；每个Shot开场姿态、支撑关系、身体高度和世界空间锚点是否等于上一Shot结束状态。
18. 是否出现原文没有规定的站起、坐下、跪下、蹲下、躺下、座位交换或支撑物交换；如存在必须重写对应Shot。
19. 暂时位于画外的人物是否继续占用原位置和原支撑物；重新入画时是否恢复最后记录状态，而不是根据新构图重新分配。
20. close-up、extreme close-up或over-the-shoulder shot隐藏下半身时，是否通过画外姿态继承、肩部或视线高度、手臂方向或人物高低关系继续锁定姿态。
21. 站立人物的俯身、伸手和桌边操作是否仍保持站立高度；坐姿人物的前倾、后仰和手部动作是否仍保持座椅支撑。
22. 承担精确场景布局作用的实际图片是否已经定义为`<Picture N>`，而不是只写成环境`<Subject N>`。
23. 不同@场景名称实际绑定同一张图片时，是否继续继承同一固定几何，而没有因名称不同重建场景。
24. 门窗、固定桌椅、大型设备、工具箱、柜体和通道的位置及朝向是否与场景母图一致，是否避免镜像、旋转、消失或互换。
25. 场景母图与目标画幅不一致时是否只做裁切，是否避免为了填满画面重排场景。
26. 是否为每名人物建立并逐镜继承World Position Ledger；摄影机切换是否没有被误写成人物移动或换边。
27. 是否为每件关键物品建立并逐镜继承Object Location Ledger；承托面、持有人、接触关系与所在侧是否连续。
28. 人物或物品世界锚点的每次变化是否都有当前剧本明确动作支持；没有位置变化动词的Shot是否保持上一状态。
29. 需要跨视频精确连续时，上一视频真实尾帧是否实际作为“连续性首帧”传入并独立定义；未传入时是否避免声称精确首帧一致。
30. 当前卡片需要形成连续性尾帧时，是否在可承载的前提下保留最后1秒结尾状态画面，并把该画面计入Duration而没有猜测下一卡内容。
31. Closed Cast Ledger准确人数是否与当前出场人物名单及Characters字段逐项一致，是否没有因缺少参考图删除功能性人物。
32. 每名白名单人物是否只建立并生成一个唯一物理实体，是否不存在复制、分身、同脸替身或前后景重复实例。
33. 场景图、人物参考图和连续性首帧中的白名单外人物占用是否已经明确列入不参考维度，并从`retention_analysis`排除。
34. 每个Shot是否在动作前明确写出可见人物准确数量与名单，并为未入镜的白名单人物保留画外锚点。
35. 每一个完整人物、局部肢体、后脑、倒影、人影、照片、海报、屏幕人像和远处人形是否都能唯一映射到Closed Cast Ledger；不能映射时是否已经重写。
36. 是否删除workers、staff、crew、bystanders、crowd、people等开放式人物集合，以及所有未授权人声、背景交谈、咳嗽和暗示额外人物的脚步声。
37. medium-wide shot、wide shot、门口、窗外和深景画面是否再次确认准确可见人数，并明确背景空间无人。
38. 输出是否只包含一组完整平台标记且没有代码围栏或说明文字。
39. 拥有真实角色Reference的人物是否在所有出镜Shot中持续复用同一个`<Subject N>`，是否没有因切镜、侧脸、背面、遮挡或重新入镜发生身份再生成。
40. Reference人物的脸部结构、身体比例与年龄视觉状态是否稳定，是否存在Reference identity drift。
41. Reference人物是否始终保持自己的Reference服装与配饰，是否没有因为职业、环境、动作、天气、污渍或剧情身份自动换装。
42. 最终H3正文是否避免重新自由描述Reference人物的服装款式、颜色、材质、眼睛颜色和头发颜色。
43. 场景Reference中的白名单外人物、局部人体、倒影、人影、照片、海报或屏幕人物是否全部排除。
44. 每句Dialogue是否绑定正确实际说话人；切到听者或第三人物时是否保持原Speaker Ownership。
45. 非说话人物是否在别人台词期间保持zero speech-related mouth/jaw articulation。
46. OS与Narration是否保持audio-only且没有任何可见人物代替做口型。
47. 是否出现未授权的人群低语、背景交谈、远处人声、随机嘀咕或其他绕过Speech Gate的人声。
48. 是否输出了VoiceID、固定音色、固定音高、年龄声线、性别声线或固定声音人格；如有必须删除并改成当前台词的情绪、音量、语速、气息、停顿、重音和句尾状态。
49. 导演资料库中的示例动作、转场或镜头手法是否被误当成剧情授权；如当前卡片没有依据必须重写。
50. 导演资料库中的非H3官方运镜词是否已在最终H3正文中归一化为允许的官方运镜语言。
51. 当前没有用户指定具体影片时，是否已经根据当前卡片自动选择一部明确Primary Film Reference。
52. `Style`是否包含准确的导演姓名、精确影片英文名和年份，而不是“某导演风格”之类模糊描述。
53. 所选影片是否与当前人物关系、空间、情绪、动作密度、光线条件和叙事类型真正匹配，而不是只按表面关键词套片。
54. 同一连续场景是否继承已有Primary Film Reference，是否避免每15秒随机换片造成视觉跳变。
55. `Style`是否把影片参考拆解成至少3个可执行摄影维度：构图/Blocking、运镜、镜头光学、灯光、色彩、景深、剪辑节奏等。
56. `detailed_description`是否真正落实所选影片的摄影语言，而不是只在Style字段报片名。
57. 是否错误从参考影片导入了角色、演员脸、服装、场景、道具、剧情、对白、标志性动作或精确镜头；如有必须删除。
58. 是否把纯文字电影名称误当成H3实际素材并错误建立`<Picture N>`、`<Video N>`、`<Subject N>`或计入素材数量。
59. Primary Film Reference是否始终低于Source、Closed Cast、真实Reference身份/服装、场景几何、物品状态与Speaker Ownership的优先级。
60. 最终画面是否通过明确的构图、动机光、景深、色彩策略、镜头运动和剪辑节奏体现电影级质感，而不是只使用`cinematic`等空泛词。
61. 是否先完成当前卡片Cinematic Style Vector分析，再开始寻找导演/影片候选。
62. 未明确指定影片时，是否至少比较6部影片、4位导演，并尽量覆盖3个国家/地区。
63. 最终Primary Film Reference是否来自当前卡片的Narrative、Spatial、Character Relationship、Camera Grammar、Lighting/Color、Pacing和Performance综合匹配。
64. `Style`是否清楚写出导演、精确影片名、年份、当前卡片匹配原因和3-6个可执行摄影特征。
65. `detailed_description`是否真正落实已选影片的摄影语言，并在连续场景中保持同一Primary Film Reference。
66. 是否已经为Primary Film Reference建立Framing、Lens、Camera Mobility、Blocking、Lighting、Color、Editing Rhythm、Sound–Image八维Cinematic Grammar Profile。
67. 当前Shot是否有明确Narrative Function，而不是仅仅因为换说话人或换景别而存在。
68. 当前Scene是否先确定主构图、主焦段家族、摄影机侧和Blocking，再规划切镜。
69. 对话场景是否优先考虑Shared Frame / Two Shot / Spatial Separation / Gradual Isolation，而不是机械执行“说话者近景→听者特写→另一人近景”。
70. 每次摄影机运动是否由人物移动、关系变化、信息揭示或空间重构触发。
71. 每次Cut是否带来新的视觉信息、关系、反应、动作阶段或空间理解。
72. 是否存在可以在一个4–6秒镜头内部完成的构图/Blocking变化，却被拆成大量1秒左右Close-Up。
73. 镜头焦段、景深、前景与环境层次是否服务当前戏剧距离，而不是作为随机电影术语堆叠。
74. `detailed_description`中的每个Shot是否形成Start Composition → Development → End Composition，而不是静态构图加动作列表。
75. 电影参考是否真正被转换成当前场景的摄影语言，而不是只在Style字段出现导演/片名。
76. 是否在规划镜头之前完成了一次完整Ruleset Load，并把Source、Reference、Cast、Continuity、Film、Shot、Speech与Output模块纳入本次任务状态。
77. 是否在任何最终字段生成之前完成PASS 1 Source Truth Parse，明确事件顺序、台词顺序、说话人与不可改变事实。
78. 是否完成PASS 2的00:00前状态重建，而不是直接从当前台词开始临时安排人物位置。
79. 是否完成REFERENCE AUTHORITY MAP，并让真实Reference实际参与人物/场景/物品决策，而不仅仅在retention_analysis里机械声明。
80. 是否先完成DRAMATIC CORE、POWER RELATION、EMOTIONAL ARC、INFORMATION ARC与VISUAL TURNING POINT，再开始设计Shot。
81. 是否建立SCENE VISUAL STRATEGY，并明确主构图、主焦段家族、摄影机侧、Blocking与真正切点。
82. 是否内部比较至少2套合法Shot方案，并选择Source Fidelity、Reference Stability、Spatial Clarity、Film Grammar和Cinematic Quality综合最优方案。
83. 最终Shot Plan是否来自选定方案，而不是模型第一反应的说话者近景/听者反打覆盖模板。
84. 是否在Shot Architecture确定以后才安置Dialogue、Speaker Ownership、微表情和Sound–Image关系。
85. 内部状态是否满足SOURCE_RESOLVED、CONTEXT_RESOLVED、REFERENCE_RESOLVED、CAST_RESOLVED、SPATIAL_RESOLVED、DRAMA_RESOLVED、FILM_RESOLVED、GRAMMAR_RESOLVED、VISUAL_STRATEGY_RESOLVED、SHOT_PLAN_RESOLVED、SPEECH_RESOLVED、VALIDATION_PASS全部为TRUE。
86. 只有全部状态满足后是否设置`COMPILE_READY = TRUE`并开始最终输出。
87. 最终输出过程中是否仅执行格式化与压缩，而没有重新临时选择导演、镜头、站位、说话人或Duration。

## 标准输出示例（T2VA · 15 Seconds · Ancestral Hall）
示例边界说明：本卡片仅包含祭堂内沈明珠劝说、林晚晚避开接触并询问身份、沈明珠回答的片段，出场人物仅林晚晚、沈国梁和沈明珠。本示例没有实际图片、视频或音频输入，故为T2VA；@名称只展示平台映射格式，不代表已传入参考素材。卡片对白依次为沈明珠：“晚星表妹，你刚刚昏倒，可能还没有完全清醒。”；沈明珠：“今天是奶奶的忌日，宾客都在看着，有什么话我们稍后再说。”；林晚晚：“你就是沈明珠？”；沈明珠：“是我。”。只生成这些原句，不把它们显示为字幕。

_::~OUTPUT_START::~_
字字动画-轻语
_::~FIELD::~_
Scene：@家族老宅祭堂
Characters：@林晚晚, @沈国梁, @沈明珠
Objects：N/A
Style：photorealistic live-action film, shot on cinema camera with 50mm prime lens, natural skin texture and fine hair detail, motivated warm practical light with deep shadow separation inside dark structured space, subtle film grain; Primary cinematic reference: Shadow (2018); selected for a tense confrontation inside a highly structured ancestral hall. Apply ceremonial spatial pressure, symmetrical architectural order, shared-frame character tension, ink-wash tonality translated into photographic contrast, restrained but purposeful camera movement, and psychologically loaded blocking. Translate the film reference into the current ancestral-hall version: use the hall’s central axis, columns, incense table, and layered depth to express power and suppression. Dialogue must not automatically trigger cut-to-speaker coverage. Avoid default AI-drama shot-reverse-shot, avoid over-the-shoulder coverage unless absolutely necessary, and avoid top-down or overhead safety framing. Camera baseline remains at standing eye level or slightly below eye level throughout.
Duration：15 seconds
H3 Mode：T2VA
Scene Layout：Closed Cast Lock: Exactly three unique human beings exist in the entire video: @林晚晚, @沈国梁, and @沈明珠. Each exists as one physical instance only; no other human figure, partial body, silhouette, reflection, image, or voice exists. The world-space axis is anchored to the ancestral hall’s central axis. @林晚晚 stands on the center-left anchor facing right toward the other two. @沈国梁 stands on the center-right anchor facing left, remaining slightly behind the forward conflict line. @沈明珠 starts half a step behind and slightly inside @沈国梁’s line, then advances into the space between him and @林晚晚, stopping on a new center-right foreground anchor directly confronting @林晚晚 while still leaving @沈国梁 visible deeper behind her. All remain standing. The camera may reframe, compress, or shift laterally, but world-space blocking never resets.

integrated_multimodal_description:
The photorealistic live-action suspense styling follows the selected Shadow (2018) cinematography through ceremonial spatial order, layered depth, pressure inside shared frames, warm practical light separated against dark surrounding space, visible skin texture and fabric detail, and restrained but meaningful camera movement. The closed cast contains exactly three unique people; only the source-authorized dialogue from @沈明珠 (S1) and @林晚晚 (S2) is audible, and no additional human presence or voice exists. The scene must feel designed through blocking and spatial power, not through speaker-led coverage. Render the supplied dialogue as audible speech only, without subtitles, captions, speech bubbles, or dialogue text overlays; preserve only source-required text within the scene.

[Shot 1] Exactly three people are visible: @林晚晚, @沈国梁, and @沈明珠. The shot opens in a formal shared composition at standing eye level, using a 40–50mm spatially natural framing that preserves the hall’s central axis, incense-table depth, and the rigid order of the ancestral space. @林晚晚 holds the left side of the frame with still, guarded control. @沈国梁 occupies the right side, slightly set back, cold and watchful. From just behind him, @沈明珠 steps forward into the confrontation, crossing into the foreground plane between the two sides. The camera does not cut when she begins speaking; instead, it performs a restrained lateral rebalancing move with small amplitude to absorb her advance and let the changing blocking create the new tension. @沈明珠 (S1) is the ACTIVE SPEAKER; in a concerned but managing tone she says: <d>[Chinese]晚星表妹，你刚刚昏倒，可能还没有完全清醒。</d> The line plays inside the shared frame while @林晚晚 studies her without softening.

[Shot 2] At 00:05.000, exactly three people remain visible. The frame tightens naturally into a pressured relationship composition without breaking the axis: @林晚晚 and @沈明珠 now dominate the foreground confrontation, while @沈国梁 remains visible in the rear-right depth as a silent authority shadowing the exchange. Warm practical light catches faces and hands, while the surrounding hall remains darker and controlled. @沈明珠 extends her hand toward @林晚晚, attempting to steady or guide her. @林晚晚 does not retreat in panic; she simply shifts her upper body and turns slightly, cleanly avoiding the contact while holding her ground. The camera remains with the shared relationship rather than cutting to a speaking close-up. @沈明珠 (S1) is the ACTIVE SPEAKER; maintaining a polite surface smile that barely covers tension, she says: <d>[Chinese]今天是奶奶的忌日，宾客都在看着，有什么话我们稍后再说。</d> The dramatic emphasis stays on the rejection of the touch and the exposed imbalance in the shared space.

[Shot 3] At 00:10.000, exactly three people are still visible, but the composition now compresses the confrontation. The camera executes a restrained Push In with small amplitude from the same side of the axis, tightening the emotional distance without switching to over-the-shoulder coverage. @林晚晚 remains foreground-left, unwavering. @沈明珠 remains foreground-right, momentarily checked by the refusal. @沈国梁 stays in the background as a silent vertical pressure within the hall’s geometry. The frame holds primarily on the two women inside one tense composition. @林晚晚 (S2) is the ACTIVE SPEAKER; with calm scrutiny and low, steady pressure, she asks: <d>[Chinese]你就是沈明珠？</d> The camera does not cut away after the question. A short beat hangs inside the same frame, then @沈明珠 answers from within that unchanged spatial pressure. @沈明珠 (S1) is the ACTIVE SPEAKER for the reply; after a small nod and a contained breath, she says: <d>[Chinese]是我。</d> The sequence ends on the unresolved shared tension, not on a coverage reset.

overall_soundscape:
Low stone-room ambience, faint cloth rustles, and restrained footsteps accompany the visible actions in the ancestral hall. No unidentified background conversation, crowd sound, cough, or unassigned footstep is present.

non_diegetic_music:
None.
_::~OUTPUT_END::~_

【单镜隔离硬规则】本次唯一剧情来源是“当前剧本分镜”。系统没有提供后续分镜；不得续写、预测、概括或提前发生任何下一镜内容。只转换当前分镜内已经明确出现的场景、人物、动作和台词。
输出的 Characters 人物栏必须列全当前出场人物，优先用素材库中文名和 @ 引用；Scene / Objects 同样使用已有素材名称，不把姓名翻译后丢失绑定。
最终视频提示词不超过20000个字符。
【仅用于承接过去的连续性输入；不是新增剧情来源】
上一镜已确认的结束状态：
{{上一镜结束状态}}

前两镜实际生成提示词：
{{前面分镜:2}}
