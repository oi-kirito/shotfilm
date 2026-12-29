"""官方 H3 模式（轻语官方做法）：母提示词 + 当前 15 秒剧本卡片，一次文本调用直接写出最终英文 H3。

- 模式：project.config_json["h3_prompt_mode"] = "official" | "fast"；没设时 U24 一律 official。
- system = 对应画风的母提示词全文（11-10「有对白无字幕版」，规则不删）+ 平台适配说明；
  母提示词里的占位符换成「见用户消息【X】」，所有逐段变化的内容都放进 user，system 各段相同、可命中前缀缓存。
- 输出照母提示词原样（11-24 用户定，与轻语一致）：平台头部 + integrated_multimodal_description/[Shot N]，
  正文用 @名称、H3 Mode 写 T2VA；clip.prompt 存这份 @ 版。提交时 bind_pictures 把 @名称 换成 <Picture N>
  并在最前面加一句中文对照（与轻语插件提交的格式相同）。老的六段 / 三段稿照旧原样提交。
- 校验只提醒、不拦截（check_output 返回提醒列表）。
"""

from __future__ import annotations

import re
from itertools import groupby
from math import isfinite
from pathlib import Path

from app.services import style_presets as _sp
from app.services.asset_aliases import DIALOGUE_TAG
from app.services.dialogue import (
    SpeechLine, fragment_speech_lines, no_voice_requested, nonverbal_only, speech_lines, split_inline_speech,
)

_DATA = Path(__file__).resolve().parents[1] / "data"
MODES = ("official", "fast")
PLACEHOLDERS = ("角色信息", "场景信息", "物品信息", "风格信息", "输入文案", "上一镜结束状态", "前面分镜:2")
REF_SECTIONS = ("subject_definitions", "summary", "retention_analysis", "detailed_description",
                "overall_soundscape", "non_diegetic_music")
BASE_SECTIONS = ("integrated_multimodal_description", "overall_soundscape", "non_diegetic_music")
LENGTH_WARN = 7000
GROUP_SEC = 15.0
GROUP_MIN_SHOTS = 3

PLATFORM_RULES = """## ShotFilm 平台适配（本节各条与上文母提示词冲突时以本节为准；上文「风格锁定」块只决定画风）
写每个 [Shot N] 时把篇幅优先给：动作 → 情绪表演 → 运镜 → 声音；站位、姿态、画外人物、服装这类连续性信息按第 6 条用最短写法带过。
1. 输出格式与文末「标准输出示例」一致：先写平台头部 Scene / Characters / Objects / Style / Duration / H3 Mode / Scene Layout（每项一行），空一行后依次写 integrated_multimodal_description（含 [Shot N] 逐镜段落）、overall_soundscape、non_diegetic_music。可以带 _::~OUTPUT_START::~_ 等分隔符和项目标识行（系统会去掉）；不输出代码围栏、分析过程或检查报告。
2. 写稿时按「无实际参考素材」处理：H3 Mode 写 T2VA，正文不写 <Picture N>、<Subject N>、<Audio N>，也不写 subject_definitions 等 Ref2VA 段落。信息库里的角色、场景、物品一律写 @名称（与信息库完全一致，不翻译、不加空格）；信息库里没有的人物或物品用原文名称的准确英文译名作为普通文字，不加 @。压缩篇幅时 @名称 不能省成代词：每个 [Shot N] 第一次提到某个角色或物品仍写 @名称。系统提交时会把 @名称 换成实际上传的参考图编号，并在最前面加一句中文对照（例如「<Picture 1> 是场景X，<Picture 2> 是角色Y。」）。
3. 首帧 / 尾帧由工作流单独输入：用户消息说明本段接上一段时，Shot 1 开场的人物位置、姿态、朝向与持物必须与【上一镜结束状态】一致。例外见第 8 条：雨伞、雨衣、帽子这类随场景变化的状态，按第 8 条的常识处理，不算不一致。
4. 时长、画幅按用户消息【平台适配（本片段）】执行。每句台词按原文语言逐字保留，中文用 <d>[Chinese]…</d>，英文用 <d>[English]…</d>，其他语言用对应标签。下文的 [Chinese] 是中文示例。中外语混说保留原词和顺序，不翻译。对白、旁白、广播和心声只在所属 [Shot N] 内按原顺序各写一次，不提前到上一镜、不移到听者反应镜或声场段。无台词的镜头不加人声。参考音频（如有）由系统提交时绑定，正文不写。
5. 服装、道具颜色以【角色信息】和【物品信息】为准，写进 integrated_multimodal_description 或角色出场的 [Shot N]：本片段出场、没有定妆图的角色写出服装款式、颜色与长短；有定妆图的角色服装颜色以定妆图为准，款式也以定妆图为准：不写颜色，也不写具体衣物名称（coat、shirt、tee、jeans、sneakers 这类），只靠第 12 条那句服装锁，避免文字和定妆图打架；本片段出现的物品写出颜色与材质，标注「无参考图」的物品只能靠这段文字确定外观，不得省略或改色。服装和物品外观全段只写一次，后面的镜头不重复。
6. 篇幅：从 Scene 到 non_diegetic_music 合计控制在 7000 字符以内（上文「不超过20000个字符」以本条为准）；这是上限不是目标，短片段照实写短，不要为凑字数扩写。参考预算：头部到 Scene Layout 约 1500，integrated_multimodal_description 开头总述约 600，每个 [Shot N] 平均约 700，6 镜及以上约 600，overall_soundscape 与 non_diegetic_music 合计约 400。省字只靠去重复，不删字段、不删台词、不删颜色，Closed Cast Lock 和每镜的人数名单永远保留：
   - 每镜人数名单用短句，例如 `Exactly two people are visible: @A and @B.`；只有 wide、medium-wide、门口或窗外构图才再补一句 no one else in the background。名单里的数字等于冒号后列出的人数，且不超过 Closed Cast Lock 的总人数；只露手、肩、后脑的人也算可见，写进名单并注明只露哪部分（例如 `Exactly one person is visible: @A, hands only.`）。
   - Scene Layout 记录整场站位，每镜只拍该镜可见名单中的人。名单外的人完全留在画外，前景和画边也不露出身体局部。
   - 可见人物的站位和姿态：Shot 1、切到新机位侧、或姿态 / 位置发生变化时写完整（世界锚点 + 姿态 + 朝向）；其余镜头用不超过 10 个词的短语确认（例如 remains seated at the entrance end），不再重复 both feet planted、hips on the slats、facing the floor 这类句子。
   - 画外人物（上文「remains off-screen 并继承锚点」）每镜一句短语带过，例如 `@B remains off-screen in place.`；不写画外人物的手、脚、视线和表情。画外人物状态发生变化或重新入画时才写清；画外人物正在说台词时，照上文对白规则写清他是 off-screen dialogue source、画内人物不对口型，这一句不受短写限制。
   - 没有台词也没有旁白的片段，不写上文「保留对白、禁止对白字幕」第 6 条那句字幕说明（系统只在有台词时补）。
7. 信息库里没有的人物（路人、樵夫、店员等）：每人写一句与已绑定角色明显不同的年龄、发型和服色，并写明 not a duplicate of @名称（对应外形最接近的那位角色），不得长成主角的样子。
8. 雨具与帽子的常识状态（优先于第 3 条和【上一镜结束状态】里的「撑开」）：人在室内不撑伞，除非原文明写在室内撑伞；进门、落座、放下东西之后，伞收拢拿在手里或靠放在门边，摘下帽子，这属于完成原动作的必要状态，不算新增动作；伞尖朝下滴水、伞挂在臂弯说明伞是收拢的。写到室内的伞时用 furled / closed，不写 open。
9. 持物连续：【上一镜结束状态】或【前面分镜】里人物手里拿着的物品（伞、书、灯、包袱等），本片段原文没写放下、交出或收起，就在该物品可见的每个 [Shot N] 里用短语写明仍在同一只手上，不得凭空消失。
10. 风格段不堆质感词（优先于上文「风格锁定」里的 Style 示例）：Style 的画风只写一句——实拍项目写实拍口径，例如 photorealistic live-action film footage, natural light, restrained naturalistic color；3D、定格、2D 等项目照上文「风格锁定」给的媒介写法，不改成实拍；不写摄影机型号、镜头型号、skin pores、vellus hair、8K、hyper-detailed 这类堆砌词。做旧、潮湿、反光只写在原文或场景信息有依据的地方，室内地面默认干燥、不反光。
11. 动作节奏：Cinematic approach（即上文的 Primary cinematic reference）只借光线、构图和空间调度，不借「静止观察、长时间凝视」的节奏，也不要以「静止、克制地观察人物」作为选片理由。每个有人物的 [Shot N] 至少写 2 个画面上看得出的身体动作（转身、抬手、迈步、低头翻看、看向对方、放下东西等；空镜、只拍物件或动物的镜头不算），对白镜头也要写手部或视线变化；人物保持不动不超过 2 秒（每段最后 1 秒的收势见第 19 条）。
12. 服装锁：每个出场角色第一次出现的 [Shot N] 写一句 wearing exactly the same outfit as in the character reference, no outfit change, no added jacket or extra layer, and keeping every accessory shown in the character reference (eyewear, rings, jewelry) in every shot, including wide shots（同一个镜头里第一次出场的多个角色合成一句）；定妆图上的眼镜、戒指这类配饰即使【角色信息】没写也照图保留，远景也不能丢；本段接上一段时同一句里加 same outfit as the previous clip。这句全段只写一次，后面的镜头不重复。只有原文明写换衣服才可以换装。
13. 强调物件用切镜：原文要强调某个物件（钟、日记、信、手机、门铃等）时，在分镜卡里对应的那个 [Shot N] 写 cut to a close-up insert of 该物件，物件停在原来的位置；不为强调物件另加 [Shot N]，镜头数和切点按用户消息里的分镜卡不变；不得用推近放大、物件飞向镜头、物件漂到人物前景来代替切镜，物件不得遮挡人物面部。
14. 构图：分镜要看人物脸部时，头部完整入画，眼睛到下巴不出画框，每段最后一个镜头也一样。单人画内对白从第一帧就看清说话人的整张脸，头顶留空，递物动作放在画面下部，不从手或道具上摇到脸。手动首帧、接戏帧和分镜明确指定的过肩或局部取景优先。分镜指定只露手、肩、后脑或物件时，维持指定取景，只写框内可见的动作；不为交代表情拉宽画面或补入人脸。
15. 不写导演名和片名（优先于上文「电影级导演/具体影片」的输出要求）：选片照常在内部比较，用来决定光线、构图、焦段、运镜和调度；但输出里不写导演姓名、影片名、年份，也不写任何真实人物姓名。Style 里原来写 Primary cinematic reference 的那一句改成 `Cinematic approach: ` 后直接写这些具体摄影特征。
16. 对白要有情绪（优先于上文「无明显冲突默认 E≤30%」和声音层「至少 2 项」的最低要求）：每句台词的 delivery 第一个词写明这句的情绪或语气（curious, eager, teasing, wary, sorrowful, cold, pleading, startled…），再写随情绪变化的音量、语速、语调起伏和句尾；原文角色名后括号里的标注（「好奇」「冷笑」「哽咽」「低声」）必须照着写进这一句，不得省略或改成中性读法；括号里的年龄、声线词（童音、沙哑）由音色参考负责，只取其中的情绪和音量部分。禁止整段都写 moderate volume / steady breath / even pace 这类平读：同一段里不同台词的情绪和语调要随剧情有变化，面部表情和身体动作跟着情绪走。台词本身仍逐字照抄，不为情绪增删改字。旁白也一样，按内容写出叙述语气（悬疑、低沉、感慨、轻快）；旁白是画外声音，不给任何可见角色写口型，也不把旁白写成角色说的话。
17. 物件状态只往前走：已经剥开、撕破、打开、吃掉、折起的物品，在后面的镜头（含近景和特写插入）里保持剥开、撕破、打开、少掉或折起，不得复原成完整的样子；两个及以上的同类可数物品（橘子、杯子、信封等）在画面里可见时写明当前准确数量（exactly N；只有一件的物品不必每镜写 exactly one），数量以【物品信息】为起点、只随原文动作增减，不得凭空多出或少掉。数量变化时写清变化前后（one lifted, two remain）；滚落、散开时写清每个落点，总数仍是 N；特写只拍到其中一个时写 one of the three。物品在画外时不必重复数量。
18. 没有台词的镜头也要有情绪（优先于上文「无明显冲突」「克制观察」「低强度稳定观察」的写法；看得见的表情不算上文禁止的「心理结论」；【风格信息】里的「克制」「沉静」只管配色和节奏，不等于面无表情）：
   - 先定本段情绪弧线：在 integrated_multimodal_description 开头总述里用一句英文写 `Emotional arc: …`（2–4 个看得见的阶段，例如 worried glance → surprised relief → shy warmth），每个 [Shot N] 落在其中一个阶段。
   - 每个 [Shot N] 里每个脸部可见的人物至少写一处脸部反应（眉、眼、嘴角、脸颊、下巴）和一处身体反应（呼吸、肩、手、身体的微动），写出强度和变化（a small shy smile spreads, his brow loosens, her breath catches then releases）；只拍到手的插入特写，用手的节奏和力度表达（fingers hesitate, then press gently）。
   - 同一个人在同一段里不重复同一个情绪写法；最后一个镜头落在这段的情绪落点，写在人物脸上（构图按第 19 条最后一个镜头的要求）。
   - 对白按分镜的说话人逐句写 @姓名 (S编号) is the ACTIVE SPEAKER; 语气: <d>[Chinese]原句</d>。切镜后再说，最后一个字说完、嘴唇闭合再切听者反应。取景允许时单独拍说话人的正脸或侧前脸。同框时先写说话人，听者 lips closed, jaw still，只用眼神、眉毛和手势回应。若原镜已有两人同框轮流发言，在第一句 </d> 后紧接 His lips close. 或 Her lips close.，再标第二人的 ACTIVE SPEAKER。旁白、内心声及画外音不写可见的 ACTIVE SPEAKER。
   - 卡片标为「仅声音」的原句按顺序完整念出一次，不出字幕、不把声音写在画面上。每句在所属 [Shot N] 内单独写一行，如 `Internal voice-over (S2), audio only: <d>[Chinese]原句</d>`。画外发言、旁白和广播分别换用 Off-screen voice、Narration、PA announcement。声音行不写 @姓名、人物图或 ACTIVE SPEAKER。心声沿用本人的音色和 S 编号。广播只从扬声器传出，不分给画中人，也不新增播音员入画。
   - 仅声音期间所有可见人物闭口、下颌静止，用眼神或手部动作回应。构图允许时让嘴部留在画外。与画内对白同镜时逐句分时，画内人说完先闭口，等心声结束再开口说下一句。只有心声的镜头仍要听到原句，不写全镜静音。
   - 不说话的人（没有台词的片段里的所有人、别人说台词时的听者）的脸部反应写眉、眼、视线、脸颊、闭着嘴的嘴角和呼吸，不写张嘴、嘴唇开合、欲言又止、默念（as if to speak、lips part and close、mouths words），也不写下颌活动或咀嚼：视频模型会把它当成说话口型，还可能配出人声。抿嘴、闭嘴微笑可以写。
   - 表情写法跟着媒介走：真人写细微的肌肉变化；3D 和二维动画写得更清楚一些（日漫可以写眼睛高光、脸红）；定格、黏土写人偶做得出的整块变化（眉形、眼皮、嘴形换一档，头和肩的姿态），不写皮肤细纹、泪光这类微表情。
   - 不得用 touching、heartwarming、emotional 这类抽象词代替具体表情；relaxed 只能和具体部位一起写（shoulders drop and relax）。
   - 画外人物不写表情（见第 6 条）；有台词的句子按第 16 条写，这里不改台词的情绪。
19. 运镜要有动机（优先于上文「无空间/信息变化 → Static Shot」、restrained 和示例里的写法，也优先于【风格信息】里「构图稳定」这类措辞——那是指构图干净，不是固定机位）：
   - 一段里至少一半的 [Shot N] 写官方术语运镜，并写清起止构图和速度（例如 slow Push In from a medium two-shot to a medium close-up of her face）；只写 small amplitude、不写起止构图的不算。
   - 动机：跟随移动的人或物用 Pan / Tilt / Truck / Tracking Shot，情绪落点用缓慢 Push In，揭示空间或关系用 Pull Out / Arc Shot（二维画面不用 Arc Shot，见本条最后一项），起身、走动用跟拍。
   - 只有需要看清细节的插入特写、对白正反打和需要静止看清的瞬间可以用 Static Shot；插入特写不要硬加运镜；相邻的 Static Shot 不超过 2 个。
   - 最后一个镜头有运镜时，在结束前至少 1 秒停稳，让结尾画面静止清楚（下一段要接尾帧）。停稳后的画面就是下一段的开场帧：人物也在最后 1 秒收住动作、停在稳定姿态（呼吸、眨眼可以），不在最后 1 秒起身、转身、递接或抛出物品；结束时画面里有两人及以上的，停在能看清这些人完整头部的双人或更宽构图上，不停在单人大特写或只拍手、物件的插入特写上，情绪落点写在这个构图里的表情上。例外：分镜卡最后一镜本身就是物件或手部特写时，照卡片写这个特写（优先于本项和第 18 条），只要求最后 1 秒停稳；这时情绪落点放在前面最后一个能看见人脸的镜头。
   - 定格动画、黏土等风格照样写运镜（motion-controlled camera move），不因风格改成全程固定机位。实拍项目可以带轻微手持呼吸感；动画、定格项目的运镜要平稳，不写手持晃动。二维画面（2D 插画、日漫）用 Pan、Tilt、Truck、缓慢 Push In / Pull Out 和前后景分层视差（multiplane parallax），不写 Arc Shot、环绕或绕着人物转这类要三维重建的运镜，免得画面被拉成 3D。
20. 【前面分镜】只用来接人物物品状态、保持同一套 Cinematic approach；它们可能是按旧规则写的，篇幅、句式和全程 Static Shot 的写法不要照抄。
21. 场景里能写字的表面（招牌、门匾、横幅、店名、纸箱、包装、围裙、屏幕、海报）：原文没给具体文字的，一律写 blank / unlettered / plain（例如 a faded, blank wooden signboard），不写 sign with Chinese characters、shop name 这类会让模型编字的说法；也不要把角色名、地名、片名写到这些表面上。原文给了文字的照原文写，并只写在原文说的那个物件上。
22. 比喻和异象按原文的尺度画：原文用比喻写天空、城市、身体发生的异常（「天空是层半透明的膜」「太阳像一颗眼珠」），写成覆盖相应范围的画面效果，写清尺度和位置（spans the entire sky from horizon to horizon、fills the whole frame behind the rooftops），不要写成悬挂、摆放或拿在手里的实物，也不要缩成画面一角的小物件；比喻本身（像山脉、像伤口）写成形状和质感，不出现真的山或伤口。
23. 相邻镜头要切得出来：相邻两个 [Shot N] 拍的是同一个人、同一个地方时（「陈磊仍低头看着指环」「李雪（认真）」连说几句），后一镜必须换景别或机位（medium shot → close-up、正面 → 侧面 / 过肩、或切到对方的反应），并在这一镜开头写 cut to …；不要写成同一景别同一角度接着演，否则视频模型会把几镜合成一个长镜头，切点和台词节奏都对不上。"""

_cache: dict[str, str] = {}


def _read(name: str) -> str:
    if name not in _cache:
        _cache[name] = (_DATA / name).read_text(encoding="utf-8-sig").replace("\r\n", "\n")
    return _cache[name]


def prompt_mode(project, *, u24: bool = True) -> str:
    cfg = getattr(project, "config_json", None) or {}
    value = str(cfg.get("h3_prompt_mode") or "").strip().lower() if isinstance(cfg, dict) else ""
    if value in MODES:
        return value
    return "official" if u24 else "fast"


_HEAD_START = re.compile(r"^(?:<(?:Picture|Audio) \d+>[^\n]*\n+)?\s*Scene\s*[：:]")
_SECTION = re.compile(r"(?m)^(?:integrated_multimodal_description|subject_definitions)\s*:")


def is_header_format(text: str | None) -> bool:
    """母提示词原样格式：（可选的中文对照行）+ Scene：… 头部 + H3 段落。"""
    head = (text or "").lstrip()
    return bool(_HEAD_START.match(head)) and bool(_SECTION.search(head))


def is_h3_text(prompt: str | None) -> bool:
    head = (prompt or "").lstrip()
    return (head.startswith("subject_definitions:") or head.startswith("integrated_multimodal_description:")
            or is_header_format(head))


def is_official_prompt(project, prompt: str | None) -> bool:
    """官方模式写好的英文稿（clip.prompt 本身就是 H3 正文）。"""
    return project is not None and prompt_mode(project) == "official" and is_h3_text(prompt)


def mother_prompt(live_action: bool) -> str:
    return _read("qingyu_h3_official_live.md" if live_action else "qingyu_h3_official_3d.md")


FLAT_2D_STYLE_LOCK = """## 风格锁定（2D 插画 / 二维动画版 · 最高优先级，覆盖全文一切风格相关表述）

1. 全片视觉风格以【风格信息】里的项目风格为准，是**二维平面绘制**的动画画面（线条、色块、笔触、纸面或版画质感按项目风格写）；不是三维 CG，也不是真人实拍。
2. `Style` 字段的 `base project style` 写二维口径，例如 `2D hand-drawn animation, flat two-dimensional illustration`，再接项目风格本身的描述；禁止写 `3D`、`CG`、`cel-shaded`、`subsurface scattering`、`PBR`、`AO`、`volumetric light`、`live-action`、`photoreal`、`film grain` 等三维或实拍向限定词。
3. 人物、材质、光影一律按二维绘制口径描述（线稿、平涂或渐变色块、笔触、纸纹、描边）；不写皮肤毛孔、三维布光、景深虚化。
4. 镜头语法（构图、调度、运镜、剪辑节奏）可以借鉴任何影片或动画，最终画面仍是二维绘制；运镜按二维动画做得出的写：平移、摇、推拉、前后景分层视差，不写环绕、Arc Shot。
5. 本条块与下文任何冲突时，以本条块为准。"""
FLAT_2D_ITEM2 = FLAT_2D_STYLE_LOCK.split("\n")[3]
FLAT_2D_ITEM3 = FLAT_2D_STYLE_LOCK.split("\n")[4]


# 12 打磨：日漫 / 赛璐璐类二维动画（日式动漫预设、提示词里写了赛璐璐的二维预设、自定义风格写了日漫 / 赛璐璐）
# 放行二维赛璐璐写法。「cel-shaded」是三维卡通渲染的说法（3D 母提示词就拿它当 3D 动漫标志），仍然禁止。
ANIME_CEL_ITEM2 = ("2. `Style` 字段的 `base project style` 写二维赛璐璐动画口径，例如 `2D cel animation, hand-drawn anime look, clean "
                   "line art, flat cel-painted colors with crisp two-tone shadows`，再接项目风格本身的描述。`cel animation`、"
                   "`cel-painted`、`anime` 在这里指二维赛璐璐，可以写；`cel-shaded` 是三维卡通渲染的说法，仍然不写。禁止 `3D`、`CG`、"
                   "`cel-shaded`、`toon-shaded render`、`subsurface scattering`、`PBR`、`AO`、`volumetric light`、`live-action`、"
                   "`photoreal` 等三维或实拍向限定词；`film grain` 只在【风格信息】本身写了胶片颗粒时写成 `analog TV-anime film grain`。")
ANIME_CEL_BASE = "2D cel animation, hand-drawn anime look, clean line art, flat cel-painted colors with crisp two-tone shadows"
ANIME_CEL_ITEM3_TAIL = "人物表情可以用日漫画法（眼睛高光变化、脸红、眼形变化），仍是二维绘制。"
_ANIME_WORDS = ("日漫", "日式动漫", "日本动漫", "日系动漫", "日本动画", "赛璐璐")


_TOON_3D_WORDS = ("三渲二", "3渲2", "卡通渲染", "toon")
_EXTRA_2D_WORDS = ("二次元",)


def _preset(style_key: str | None, style_text: str | None):
    public = getattr(_sp, "preset_of_style", None)  # 打磨13：风格库给了公开函数就用它，老版本退回下面的私有名字
    if public is not None:
        return public(style_key, style_text)
    preset = _sp.preset_for(style_key) if (style_key or "").strip() else None
    if preset is None:
        by_prompt = getattr(_sp, "_PRESET_KEY_BY_PROMPT", {})
        preset = _sp.STYLE_PRESETS.get(by_prompt.get(" ".join(str(style_text or "").split()), ""))
    return preset


def _strip_negated(text: str) -> str:
    public = getattr(_sp, "strip_negated", None)
    if public is not None:
        return public(text)
    negated = getattr(_sp, "_NEGATED", None)
    return negated.sub("", text) if negated is not None else text


def is_flat_2d(style_key: str | None, style_text: str | None = "") -> bool:
    """官方英文稿用不用二维风格锁：预设照 style_presets.is_flat_2d_style；自定义风格再按媒介关键词猜
    （「日漫」「赛璐璐」「水彩插画」原来不含「二维 / 2D」字样就被写成 3D anime CG）。三渲二这类卡通渲染仍按三维。"""
    if _sp.is_flat_2d_style(style_key, style_text):
        return True
    try:  # 只是放宽自定义风格的判断；风格库接口变了也不能让写稿报错，退回原来的判断
        if _preset(style_key, style_text) is not None:
            return False
        text = _strip_negated(str(style_text or ""))
        if not text.strip() or any(word in text for word in _TOON_3D_WORDS):
            return False
        medium = _sp.guess_medium(text)
        return medium in (_sp.MEDIUM_2D, _sp.MEDIUM_2D_PAINT) or (not medium and any(w in text for w in _EXTRA_2D_WORDS))
    except Exception:  # noqa: BLE001
        return False


def is_anime_cel(style_key: str | None, style_text: str | None = "") -> bool:
    """二维赛璐璐动画：日式动漫预设，或提示词写了赛璐璐的二维预设；自定义风格按关键词（先去掉否定说法）。"""
    try:  # 判断不了就按普通二维写（只是少放行一个写法），不让写稿报错
        preset = _preset(style_key, style_text)
        if preset is not None:
            if _sp.preset_medium(preset.key) not in (_sp.MEDIUM_2D, _sp.MEDIUM_2D_PAINT):
                return False
            return preset.category == "日式动漫" or "赛璐璐" in _strip_negated(preset.prompt)
        text = _strip_negated(str(style_text or ""))
        if any(word in text for word in _TOON_3D_WORDS) or re.search(r"(?i)3d|三维", text):
            return False
        return any(word in text for word in _ANIME_WORDS) or bool(re.search(r"(?i)\banime\b", text))
    except Exception:  # noqa: BLE001
        return False


def flat_2d_lock(anime_cel: bool = False) -> str:
    if not anime_cel:
        return FLAT_2D_STYLE_LOCK
    return FLAT_2D_STYLE_LOCK.replace(FLAT_2D_ITEM2, ANIME_CEL_ITEM2).replace(
        FLAT_2D_ITEM3, FLAT_2D_ITEM3 + ANIME_CEL_ITEM3_TAIL)


def _flat_2d(text: str, anime_cel: bool = False) -> str:
    """11-25 P6：2D 插画风格把 3D 母提示词开头的「风格锁定（3D动漫版）」整段换掉，其余规则原样保留。"""
    block = flat_2d_lock(anime_cel)
    if text.startswith("## 风格锁定"):
        cut = text.find("\n## ", 5)
        if cut > 0:
            return block + "\n" + text[cut:]
    return block + "\n\n" + text


PRESET_3D_STYLE_LOCK = """## 风格锁定（按项目风格预设 · 最高优先级，覆盖全文一切风格相关表述，包括下文示例里的 3D anime / cel-shaded 写法）

1. 全片视觉风格固定为【风格信息】里的项目风格，英文媒介是：`{medium}`。
2. `Style` 字段的 `base project style` 照抄上面这句英文，再接项目风格本身的配色与光影；不得改写成 `3D anime CG`、`cel-shaded`、`subsurface-scattering skin`（除非上面这句英文本身就有）；禁止 `live-action`、`film grain`、`camera noise`、`documentary` 等实拍向词。
3. 人物、材质、光影一律按这种媒介描述（例如定格动画写 handcrafted puppets、miniature set、tactile materials；写实三维写 3D render 的材质与布光），不写真人皮肤毛孔、胶片颗粒。参考图看起来像真人照片时，只取其中的身份、发型、服装和配色，画面质感仍按本条。
4. `Cinematic approach` 只借构图、调度、运镜、焦段和剪辑节奏，最终画面仍是上面这种媒介。
5. 本条块与下文任何冲突时，以本条块为准。"""


def _preset_3d(text: str, medium: str) -> str:
    """11-25 晚：非动漫类 3D 预设（定格、黏土、微缩、写实三维…）把 3D 动漫风格锁换成按预设写的风格锁。"""
    block = PRESET_3D_STYLE_LOCK.replace("{medium}", medium.strip().rstrip("."))
    if text.startswith("## 风格锁定"):
        cut = text.find("\n## ", 5)
        if cut > 0:
            return block + "\n" + text[cut:]
    return block + "\n\n" + text


def official_system(live_action: bool, *, flat_2d: bool = False, medium_3d: str = "", anime_cel: bool = False) -> str:
    text = mother_prompt(live_action)
    if flat_2d and not live_action:
        text = _flat_2d(text, anime_cel)
    elif medium_3d and not live_action:
        text = _preset_3d(text, medium_3d)
    for name in PLACEHOLDERS:
        text = text.replace("{{" + name + "}}", f"（见用户消息【{name}】）")
    return text + "\n\n" + PLATFORM_RULES


def storyboard_rules(live_action: bool) -> str:
    """拆镜用：官方小说转剧本模板的规则部分（去掉输出模板与 {{小说原文}}），每组 4–5 镜，输出仍是 shots JSON。"""
    text = _read("qingyu_storyboard_official_live.md" if live_action else "qingyu_storyboard_official_3d.md")
    cut = text.find("十七、正式输出模板")
    if cut > 0:
        text = text[:text.rfind("=====", 0, cut)].rstrip("=\n ")
    text = text.replace("4—5个镜头", "3—5个镜头").replace("4—5镜", "3—5镜")
    return (
        "\n\n## 官方分镜规则（轻语小说转剧本模板）\n" + text
        + "\n\n## 输出适配\n以上规则决定怎么分组、怎么分镜；输出仍按本次要求的 shots JSON："
        "每组即一个 production_group（15 秒、4–5 镜），每镜 body 照抄原文，duration 为 1–5 秒、0.5 秒步长；"
        "frame_prompt 写场景、人物、物品、站位与开场构图（场景只写这一镜开场时就在的环境和固定物，后面才发生的事件不写进来），"
        "video_prompt 写焦段·机位·构图、具体动作、对白同步表演与结束状态。"
        "整段剧本演完不足 15 秒时只出一组短组。不输出【第X集】标题、@ 分隔或检查报告。"
    )


_AUDIO_ONLY = {"inner": "Internal voice-over", "offscreen": "Off-screen voice",
               "narration": "Narration", "broadcast": "PA announcement"}
_DIALOGUE_EMOTION = re.compile(r"^\s*([^\s：:（(△]{1,12})\s*[（(]([^）)]{1,40})[）)]\s*[：:]\s*\S")
CARD_DETAIL_NOTE = ("（【】里的站位、机位、动作和配音状态是拆镜时写的参考，与原文冲突时以原文为准；它们不是台词，不新增剧情。"
                    "开场站位·构图里的场景描述如果提到本片段原文没写的事件或物件（车开来、有人走来、天色变化），不要画进本片段。）")


def _card_clip(text: str, limit: int = 360) -> str:
    value = " ".join(str(text or "").split())
    return value if len(value) <= limit else value[:limit] + "…"


def _planned_cuts(durations: list[float]) -> list[int]:
    """分镜卡与返修共用的累计切点（毫秒），只采信完整的逐镜时长。"""
    if len(durations) < 2 or not all(isfinite(d) and d > 0 for d in durations):
        return []
    cuts, elapsed = [], 0.0
    for seconds in durations[:-1]:
        elapsed += seconds
        cuts.append(round(elapsed * 1000))
    return cuts


def _cut_stamp(milliseconds: int) -> str:
    minutes, ms = divmod(milliseconds, 60000)
    return f"{minutes:02}:{ms / 1000:06.3f}"


def card_text(members, *, header: str = "", clip_limit: int = 360, names: set[str] | None = None) -> str:
    """当前剧本卡片：镜头1（4秒）：原文…（台词原样）。

    11-25 P5-A：成员可以是 (秒, 原文) 或 (秒, 原文, frame_prompt, video_prompt)。有后两项时
    照轻语卡片补「开场站位·构图」「焦段·机位·动作」，原文里「名字（情绪）：台词」补一条配音指令
    （只写状态，不重复台词）。不调模型，只把拆镜已经写好的字段带给母提示词。"""
    rows = [header.strip()] if (header or "").strip() else []
    detailed = bool(rows)
    durations = []
    for index, item in enumerate(members, 1):
        seconds, body = float(item[0] or 0), item[1]
        durations.append(seconds if len(item) >= 4 else 0)
        frame = str(item[2] or "").strip() if len(item) > 2 else ""
        video = str(item[3] or "").strip() if len(item) > 3 else ""
        rows.append(f"镜头{index}（{seconds:g}秒）：{(body or '').strip() or '（本镜没有正文）'}")
        if index == 1 and frame:
            rows.append(f"  【开场站位·构图：{_card_clip(frame, clip_limit)}】")
            detailed = True
        if video:
            rows.append(f"  【焦段·机位·动作：{_card_clip(video, clip_limit)}】")
            detailed = True
        number = 0
        for line in split_inline_speech(body, names=names).splitlines():
            parsed = speech_lines(line, shot=True, names=names)
            if not parsed:
                continue
            number += 1
            cue = parsed[0]
            if cue.kind != "dialogue":
                owner = f"｜音色：{cue.speaker}" if cue.speaker and cue.kind != "broadcast" else ""
                rows.append(f"  【仅声音｜第{number}句｜{_AUDIO_ONLY[cue.kind]}{owner}｜逐字保留，画中人闭口，不出字幕】")
                detailed = True
                continue
            m = _DIALOGUE_EMOTION.match(line)
            if m:
                rows.append(f"  【配音指令：{m.group(1)}｜状态：{m.group(2)}｜对白：见本镜原文，不重复】")
                detailed = True
    # 正式写稿的四项分镜卡可有半秒切点。两项旧卡保持原样，时长缺失时不猜切点。
    if planned := _planned_cuts(durations):
        cuts = [f"[Shot {index}] At {_cut_stamp(ms)}" for index, ms in enumerate(planned, 2)]
        rows.append("【镜头切点按下列时间逐镜写入，优先于母提示词的整数秒要求，不取整：" + "；".join(cuts) + "】")
    if detailed:
        rows.append(CARD_DETAIL_NOTE)
    return "\n".join(rows)


def card_dialogue(bodies: list[str], *, names: set[str] | None = None) -> list[str]:
    return [line.text for body in bodies for line in fragment_speech_lines(body, names=names)]


def h3_mode(pictures: int, first_frame: bool, last_frame: bool) -> str:
    if pictures:
        return "Ref2VA"
    if first_frame and last_frame:
        return "FL2VA"
    if first_frame:
        return "I2VA"
    if last_frame:
        return "L2VA"
    return "T2VA"


def picture_table(pictures: list[str]) -> str:
    if not pictures:
        return "无（本片段不上传参考图）"
    return "\n".join(f"<Picture {index}> = {label}" for index, label in enumerate(pictures, 1))


# 与 comic._generate_official_h3 生成 labels 的后缀一致：名字 + 定妆图/场景图/道具图，精确匹配避免「林」误中「林川定妆图」
_PIC_SUFFIX = ("定妆图", "场景图", "道具图")
_NO_PIC = "（无参考图：外观只以本条文字为准，出现时必须把颜色、材质写进英文稿）"
_CHAR_NOTE = "（服装款式、颜色以本条为准，出场时必须写进英文稿）"
# 11-27：维度囚笼陈磊文字写风衣+圆领衫+牛仔裤，定妆图是大衣+马甲+白衬衫+西裤；稿子照文字写款式，成片全成了 T 恤牛仔裤。
# 有定妆图就连款式也不写（comic 那边同时把描述里的服装句去掉），只留服装锁那句让模型看图
_CHAR_NOTE_PICTURED = "（有定妆图：服装颜色以定妆图为准，款式也以定妆图为准；英文稿不写颜色，也不写具体衣物名称，只写平台规则第 12 条那句服装锁）"
# 11-25 P10：黑白风格颜色改写成深浅
_NO_PIC_MONO = "（无参考图：外观只以本条文字为准；黑白画面把颜色换算成深浅明暗写进英文稿，不写颜色词）"
_CHAR_NOTE_MONO = "（黑白画面：服装款式以本条为准，颜色只换算成深浅明暗写进英文稿，不写颜色词）"
_CHAR_NOTE_PICTURED_MONO = "（有定妆图：服装以定妆图为准，英文稿不写具体衣物名称；黑白画面不写颜色）"


def annotate_assets(text: str, pictures: list[str], *, kind: str, monochrome: bool = False) -> str:
    """给「- 名：描述」行加提示：角色强调服装；没有参考图的物品 / 场景标注只靠文字。"""
    if not (text or "").strip() or text.strip() == "无":
        return text
    rows = []
    for row in text.split("\n"):
        m = re.match(r"^- ([^：:]+)[：:]", row)
        if m and row.strip():
            name = m.group(1).strip()
            pictured = any(label in {name + s for s in _PIC_SUFFIX} for label in pictures or [])
            if kind == "character":
                if monochrome:
                    row += _CHAR_NOTE_PICTURED_MONO if pictured else _CHAR_NOTE_MONO
                else:
                    row += _CHAR_NOTE_PICTURED if pictured else _CHAR_NOTE
            elif not pictured:
                row += _NO_PIC_MONO if monochrome else _NO_PIC
        rows.append(row)
    return "\n".join(rows)


def _at_names(text: str) -> str:
    """信息库行改成 @名称（母提示词的映射写法）。"""
    if not (text or "").strip() or text.strip() == "无":
        return text
    return re.sub(r"(?m)^- (?!@)", "- @", text)


def build_user(*, characters: str, scenes: str, props: str, style: str, card: str,
               previous_end: str, previous_prompts: str, pictures: list[str],
               first_frame: bool, last_frame: bool, duration: float, ratio: str,
               audio_speakers: list[str] | None = None, monochrome: bool = False,
               condense_previous_prompts: bool = True, manual_first_frame: bool = False) -> str:
    """pictures 只用来标注哪些素材有参考图；写稿一律按 T2VA、@名称，编号提交时再换。"""
    if manual_first_frame:
        frames = ["Shot 1 按用户指定首帧的取景和可见人物开场（首帧由工作流单独输入）。"
                  "同场时承接已发生的动作结果；首帧未入画的人物仅作连戏记录。"]
    elif first_frame:
        frames = ["本段开场接上一段真实尾帧（工作流单独输入）。"
                  "Shot 1 承接尾帧可见状态；【上一镜结束状态】有记录时用于核对，缺失时不推测人物位置或持物。"]
    else:
        frames = ["本段不接上一段尾帧。"]
    if last_frame:
        frames.append("本段结尾要收在下一段的开场画面上（工作流单独输入尾帧）。")
    adapt = [
        "- H3 Mode：T2VA（参考图由系统按 @名称 绑定后随请求发送，正文不写 <Picture N>）",
        "- " + " ".join(frames),
        f"- 时长：{float(duration or 0):g} 秒（Duration 按此值，镜头切点与合计不得改变）",
        f"- 画幅：{ratio or '16:9'}",
    ]
    if audio_speakers:
        adapt.append("- 参考音频：" + "、".join(audio_speakers) + "（系统提交时自动绑定，正文不要写 <Audio N>）")
    if monochrome:
        adapt.append("- 黑白画面（优先于平台规则第 5 条的颜色要求）：项目是黑白风格，服装、道具、场景一律写深浅明暗"
                     "（black / white / dark gray / light gray tones），不写其他颜色词；【角色信息】【物品信息】里的颜色只用来判断深浅。")
    parts = [
        ("角色信息", _at_names(annotate_assets(characters, pictures, kind="character", monochrome=monochrome))),
        ("场景信息", _at_names(annotate_assets(scenes, pictures, kind="scene", monochrome=monochrome))),
        ("物品信息", _at_names(annotate_assets(props, pictures, kind="prop", monochrome=monochrome))), ("风格信息", style),
        ("输入文案", "【当前剧本分镜开始】\n" + card + "\n【当前剧本分镜结束】"),
        ("上一镜结束状态", previous_end or "无"),
        ("前面分镜:2", (condense_previous(previous_prompts) if condense_previous_prompts else previous_prompts) or "无"),
        ("平台适配（本片段）", "\n".join(adapt)),
    ]
    body = "\n\n".join(f"【{name}】\n{(value or '').strip() or '无'}" for name, value in parts)
    return body + "\n\n请按系统提示词的全部规则，为【输入文案】这一张卡片输出最终结果（含平台头部字段）。"


_MARKER = re.compile(r"(?m)^\s*_::~[A-Z_]+::~_\s*$\n?")
_HEADER = re.compile(r"(?m)^\s*(?:Scene|Characters|Objects|Style|Duration|H3 Mode|Scene Layout)\s*[：:].*$\n?")


# 11-24：官方英文稿不带导演名和片名（用户定）。模型照母提示词写了也在这里改掉；提交前对老稿再过一遍。
_FILM_REF_YEAR = re.compile(
    r"Primary (?:cinematic|film) reference\s*[:：]\s*[^\n]{0,200}?\(\s*(?:18|19|20)\d{2}\s*\)\s*[;；,，.。]?\s*",
    re.IGNORECASE)
_FILM_REF_DASH = re.compile(
    r"Primary (?:cinematic|film) reference\s*[:：]\s*[^;；\n]{1,120}?\s[—–-]\s[^;；\n]{1,120}?[;；]\s*", re.IGNORECASE)
_SELECTED_FOR = re.compile(r"(Cinematic approach: )selected (?:for|because of) (?:its |their |the )?", re.IGNORECASE)


def strip_film_reference(text: str) -> str:
    """把「Primary cinematic reference: 导演 — 片名 (年份); selected for …」改成「Cinematic approach: …」，摄影特征保留。"""
    value = text or ""
    if "reference" not in value.lower():
        return value
    value = _FILM_REF_YEAR.sub("Cinematic approach: ", value)
    value = _FILM_REF_DASH.sub("Cinematic approach: ", value)
    value = _SELECTED_FOR.sub(r"\1", value)
    return value


def clean_output(text: str) -> str:
    """去代码围栏、平台分隔符和项目标识行；保留 Scene… 平台头部。老格式从第一个 H3 段落开始。"""
    value = (text or "").strip()
    value = re.sub(r"^```[a-zA-Z]*\s*", "", value)
    value = re.sub(r"\s*```\s*$", "", value)
    if "_::~FIELD::~_" in value:
        value = value.split("_::~FIELD::~_", 1)[1]  # 前面是 OUTPUT_START 和项目标识行
    value = value.split("_::~OUTPUT_END::~_", 1)[0]
    value = _MARKER.sub("", value).strip()
    value = strip_film_reference(value)
    head = re.search(r"(?m)^[ \t]*Scene[ \t]*[：:]", value)
    if head:
        return value[head.start():].strip()
    starts = [pos for pos in (value.find("subject_definitions:"), value.find("integrated_multimodal_description:")) if pos >= 0]
    return value[min(starts):].strip() if starts else value


_KIND_CN = {"character": "角色", "scene": "场景", "prop": "物品"}
CAST_SHEET_RULE = ("Match each person's face, hair and wardrobe to their own sheet across cuts. Scene Layout maps positions only. "
                   "Each shot shows only its listed cast, each at most once. Keep others fully off screen. "
                   "Honor supplied first frames, inserts and over-the-shoulder shots. Otherwise hold the solo "
                   "speaker's full face with headroom from the first frame through the final syllable before cutting away.")
_CHAR_BIND = re.compile(r"<Picture (\d+)> 是角色(.+?)(?:的定妆图|[，。（(]|$)", re.M)
_STRAY_AT = re.compile(r"@(?=[^\s@<>,.;:!?，。；：、）)\]】\"'])")
_BIND_LINE = re.compile(r"^<(?:Picture|Audio) \d+> 是")


def add_bindings(text: str, items: list[str]) -> str:
    """把中文对照项并进最前面那一行（没有就新起一行）。"""
    items = [item for item in items if item]
    if not items:
        return text
    body = (text or "").lstrip()
    first, sep, rest = body.partition("\n")
    if _BIND_LINE.match(first):
        return first.rstrip("。") + "，" + "，".join(items) + "。" + sep + rest
    return "，".join(items) + "。\n" + body


def _insert_after_description(text: str, sentence: str) -> str:
    m = re.search(r"(?m)^(?:integrated_multimodal_description|detailed_description)[ \t]*:[ \t]*\n?", text)
    if not m:
        cut = text.find("\noverall_soundscape:")
        return (text[:cut] + "\n" + sentence + text[cut:]) if cut >= 0 else text.rstrip() + "\n" + sentence
    head = text[:m.end()].rstrip(" \t")
    if not head.endswith("\n"):
        head += "\n"
    return head + sentence + "\n" + text[m.end():]


def bind_pictures(text: str, bindings: list[tuple[str, str, int]], *, library_names: list[str] | None = None,
                  opening_frame: bool = False) -> str:
    """提交前：@名称 → <Picture N>（bindings 按实际上传顺序），没上传图的 @名称 去掉 @，最前面加中文对照句。"""
    text = strip_film_reference(text)
    pictured: dict[str, int] = {}
    items = ["<Picture 1> 是开场接戏帧（上一段真实尾帧），只用于 0 秒开场状态"] if opening_frame else []
    has_character = False
    for name, kind, number in bindings:
        name = (name or "").strip()
        if not name:
            continue
        if kind == "character":
            has_character = True
            items.append(f"<Picture {number}> 是角色{name}的定妆图（多视图均为同一人，仅按本镜可见名单入画）")
        else:
            items.append(f"<Picture {number}> 是{_KIND_CN.get(kind, '参考')}{name}")
        pictured.setdefault(name, number)
    names = sorted({*pictured, *(n.strip() for n in (library_names or []) if n and n.strip())}, key=len, reverse=True)
    pattern = re.compile("@(" + "|".join(re.escape(n) for n in names) + ")") if names else None
    parts = DIALOGUE_TAG.split(text)
    for i in range(0, len(parts), 2):
        if pattern:
            parts[i] = pattern.sub(lambda m: f"<Picture {pictured[m[1]]}>" if m[1] in pictured else m[1], parts[i])
        parts[i] = _STRAY_AT.sub("", parts[i])
    text = "".join(parts)
    if has_character:
        text = _insert_after_description(text, CAST_SHEET_RULE)
    text = reinforce_no_subtitles(text)
    return add_bindings(text, items)


SPOKEN_LINE_RULE = ("Speech is audio only. Keep the lower third photographic from the first syllable to the last,"
                    " with uninterrupted scene textures and no lettering or overlays.")
NO_SUBTITLE_TAIL = "Keep dialogue on the soundtrack only. No burned-in subtitles or captions anywhere in the video."


def reinforce_no_subtitles(text: str) -> str:
    """按镜头补齐声音约束，不依赖空行分段，也不改台词和声场描述。"""
    if "<d>" not in (text or ""):
        return text
    m = re.search(r"(?m)^(?:integrated_multimodal_description|detailed_description)[ \t]*:", text)
    if not m:
        return text
    tail = re.search(r"(?m)^(?:overall_soundscape|non_diegetic_music)\s*:", text[m.end():])
    end = m.end() + tail.start() if tail else len(text)
    body = text[m.end():end]
    if "<d>" not in body:
        return text
    for _, shot in _shots(body) or [("", body)]:
        if "<d>" in shot and SPOKEN_LINE_RULE not in shot:
            line = shot.partition(NO_SUBTITLE_TAIL)[0].rstrip()
            body = body.replace(line, line + " " + SPOKEN_LINE_RULE, 1)
    if NO_SUBTITLE_TAIL not in body:
        body = body.rstrip() + "\n\n" + NO_SUBTITLE_TAIL + "\n"
    return text[:m.end()] + body + text[end:]


def bind_extra_pictures(text: str, numbers) -> str:
    return add_bindings(text, [f"<Picture {n}> 是用户附加参考图（弱参考：只取相关视觉细节，不改变动作、构图和角色身份）"
                               for n in numbers])


def bind_state_reference(text: str, picture: int) -> str:
    """同场切镜：上一镜真实尾帧只作物理状态参考。"""
    text = add_bindings(text, [f"<Picture {picture}> 是上一镜真实尾帧，只作物理状态参考"])
    return _insert_after_description(text, (
        f"At the cut, use <Picture {picture}> for physical continuity only: positions, posture, possession, "
        "prop state and clothing carry over; begin directly in the new shot composition without copying its "
        "camera view, replaying its action, or adding people."))


_NARRATOR_NAMES = {"旁白", "画外音", "VO", "vo", "OS", "os"}


def voice_label(who: str) -> str:
    """英文稿里怎么称呼这个声音：旁白写成 the off-screen narrator（稿子里本来就写 narrator）。"""
    return "the off-screen narrator" if (who or "").strip() in _NARRATOR_NAMES else who


VOICE_TIMBRE_ONLY = ("Each <Audio N> reference sets only the speaker's timbre; it is a flat sample, so do not copy its"
                     " neutral reading — every line's emotion, intonation, pace and volume follow that line's written delivery.")


VOICEOVER_CLOSURE = " while all visible lips remain completely closed."
_VOICEOVER_START = "\nFor the following audio-only line, all visible people keep lips closed and jaws still."
_OLD_VOICEOVER_START = " During this line all visible people keep lips closed and jaws still."


def _voice_patterns(names: set[str]):
    # 只允许名单里已知的全名跨空格，不能把 @Mary 后面的英文动作吞进名字。
    phrases = sorted((re.escape("@" + name) for name in names if " " in name), key=len, reverse=True)
    tag = r"@[^\s.,，。:：;；()、!?]+"
    if phrases:
        tag = rf"(?:{'|'.join(phrases)}(?!\w)|{tag})"
    face = rf"(?:{tag}|<(?:Picture|Subject) \d+>(?:\s*\((?!S\d+\))[^()\n]+\))?)"
    source = re.compile(
        rf"(?:{face}|(?=\(S\d+\))|(?:the )?(?:train )?PA (?:system|announcement)|"
        r"(?:the )?(?:off-screen )?narrator|internal voice-over|off-screen voice|narration)"
        r"\s*(?:\((S\d+)\)|(?=is the ACTIVE SPEAKER|(?:says|speaks|whispers)\b))", re.I)
    return tag, face, source


_SOLO_REPLY = re.compile(r"(?:^|(?<=[.!?\n]))\s*(He|She) (?:replies|answers|says|asks|whispers)\s*:\s*$", re.I)
_VOICE_PREFIX = re.compile(
    r"^(?:[\s,:：;.]+|is the ACTIVE SPEAKER|(?:says|speaks|whispers|asks|replies|answers)\b|audio[- ]only|lip-sync: none|"
    r"(?:inner|internal) (?:monologue|voice|speech))+", re.I)


def _spoken_words(text: str) -> list[str]:
    return re.findall(r"<d>\s*(?:\[[^\]]+\])?([^<]*)</d>", text or "")


def _turn_key(text: str) -> str:
    # 只用来对齐声源，保留稿件原字与语气。数字间的点、逗号不能丢。
    return re.sub(r"[\s，。；！？…、;!?“”「」『』]|(?<!\d)[.,]|[.,](?!\d)", "", text)


def _align_turns(lines: list[SpeechLine], words: list[str]) -> list[SpeechLine]:
    """允许同一人、同一声源内拆句和并句。跨人、从心声转对白或改字时不能猜。"""
    matched = []
    for _, group in groupby(lines, key=lambda line: (line.speaker, line.kind)):
        turns = list(group)
        source = "".join(_turn_key(line.text) for line in turns)
        if not source:
            return []
        offset = 0
        while offset < len(source):
            if len(matched) >= len(words):
                return []
            word = words[len(matched)]
            key = _turn_key(word)
            if not key or not source.startswith(key, offset):
                return []
            matched.append(turns[0]._replace(text=word))
            offset += len(key)
    return matched if len(matched) == len(words) else []


_DIRECTED_ID = re.compile(r"(?m)^(" + "|".join(_AUDIO_ONLY.values()) + r")(?: \((S\d+)\))?(?=, audio only)")


def _align_audio_only_ids(text: str, ordered: list[SpeechLine]) -> str:
    """同一人的心声和对白共用其 S 编号，不能沿用听者的编号或按音色槽位猜。"""
    if not ordered or _VOICEOVER_START not in text:
        return text
    parts = re.split(r"(<d>[^<]+</d>)", text)
    if len(parts) != 2 * len(ordered) + 1:
        return text
    # 只相信逐句核对过的画内发言。多人共用编号或同一人有多个编号时不据此改稿。
    ids: dict[str, set[str]] = {}
    speakers: dict[str, set[str]] = {}
    for line, before in zip(ordered, parts[::2]):
        if line.kind != "dialogue" or not line.speaker or before.count("ACTIVE SPEAKER") != 1:
            continue
        if marker := re.search(r"@" + re.escape(line.speaker) + r" \((S\d+)\) is the ACTIVE SPEAKER\b", before):
            ids.setdefault(line.speaker, set()).add(marker[1])
            speakers.setdefault(marker[1], set()).add(line.speaker)
    confirmed = {who: number for who, numbers in ids.items() for number in numbers
                 if len(numbers) == 1 and len(speakers[number]) == 1}
    if not confirmed:
        return text
    for index, line in enumerate(ordered):
        prefix, marker, turn = parts[index * 2].rpartition(_VOICEOVER_START)
        if not marker or not (label := _DIRECTED_ID.search(turn)):
            continue
        number = confirmed.get(line.speaker) if line.kind in {"inner", "offscreen", "dialogue"} else None
        if not number and label[2] not in confirmed.values():
            continue
        # 广播等独立声源撞号时只解除错绑，保留逐句音色和语气。
        suffix = f" ({number})" if number else ""
        turn = turn[:label.end(1)] + suffix + turn[label.end():]
        parts[index * 2] = prefix + marker + turn
    return "".join(parts)


def direct_voiceovers(text: str, bodies: list[str | list[SpeechLine]], refs: list[tuple[str, str]]) -> str:
    """按原文校准发声角色。遇到并镜或拆镜，只在全部台词逐句吻合时跨镜对齐。"""
    shots = [shot for _, shot in _shots(text)]
    names = {name.lstrip("@") for name in _header_names(text, "Characters")} | {name for name, _ in refs}
    lines = [fragment_speech_lines(body, names=names) if isinstance(body, str) else body for body in bodies]
    ordered = _align_turns([line for group in lines for line in group], _spoken_words("".join(shots)))
    if ordered:
        offset = 0
        lines = []
        for shot in shots:
            count = shot.count("<d>")
            lines.append(ordered[offset:offset + count])
            offset += count
    directed = direct_voice_groups(text, list(zip(shots, lines)), refs, verified_order=bool(ordered))
    return _align_audio_only_ids(directed, ordered)


def direct_voice_groups(
    text: str, groups: list[tuple[str, list[SpeechLine]]], refs: list[tuple[str, str]],
    *, verified_order: bool = False,
) -> str:
    """工作台逐镜匹配，画布按已校验的整段台词顺序匹配。"""
    audio = {who: i for i, (who, _) in enumerate(refs, 1)}
    known = {name.lstrip("@") for name in _header_names(text, "Characters")} | set(audio)
    tag, face, source_pattern = _voice_patterns(known | {line.speaker for _, lines in groups for line in lines})
    active_turn = re.compile(rf"({tag})(?=(?: \(S\d+\))? is the ACTIVE SPEAKER\b)")
    compact_turn = re.compile(
        rf"(?:^|(?<=[.!?。！？\n]))\s*({tag})(?P<slot> \(S\d+\))?\s+"
        r"(?P<verb>says|replies|answers|asks|whispers)\s*[:：]\s*$", re.I,
    )
    voices = {}
    for shot, lines in groups:
        if not lines:
            continue
        parts = re.split(r"(<d>[^<]+</d>)", shot)
        if len(parts) != 2 * len(lines) + 1:
            continue
        visible = _HEADCOUNT.search(parts[0])
        cast = set(re.findall(tag, visible[4])) if visible and visible[4] else set()
        clear_cast = (bool(cast) and _count_word(visible[1]) == len(cast)
                      and not _HIDDEN_MOUTH.search(visible[4]) and not _INSERT_SHOT.search(visible[4]))
        for i, line in enumerate(lines):
            words = re.sub(r"^<d>\s*(?:\[[^\]]+\])?|</d>$", "", parts[2 * i + 1])
            if _norm(words) != _norm(line.text):
                continue
            before = parts[2 * i].replace(_OLD_VOICEOVER_START, _VOICEOVER_START)
            reaction = False
            # 反打在剧本里仍是普通对白。再次提交已校准的反打稿时，也要随音色增删和排序重绑。
            if (line.kind == "dialogue" and verified_order and clear_cast and "@" + line.speaker not in cast
                    and _VOICEOVER_START in before
                    and (directed := _DIRECTED_ID.search(before.rpartition(_VOICEOVER_START)[2]))
                    and directed[1] == _AUDIO_ONLY["offscreen"]):
                line = line._replace(kind="offscreen")
            if line.kind == "dialogue":
                actor = "@" + line.speaker
                active = active_turn.search(before)
                # 母模板也用「@姓名 (S1) says:」。原话按序对齐，真正的发言人只在画外时沿用反打处理。
                if (verified_order and not active and clear_cast and (actor in cast or line.speaker in known)
                        and not re.search(r"active speaker|voice[- ]?over|off[- ]?screen|no lip-sync", before, re.I)
                        and (turn := compact_turn.search(before)) and turn["slot"] and turn[1] in cast):
                    before = before[:turn.start("verb")] + "is the ACTIVE SPEAKER; " + before[turn.start("verb"):]
                    parts[2 * i] = before
                    active = active_turn.search(before)
                # “She replies:” 漏标了人名。只在唯一可见角色与原句归属都确定时补回。
                if (not active and clear_cast and cast == {actor}
                        and not re.search(r"active speaker|voice[- ]?over|off[- ]?screen|no lip-sync", before, re.I)
                        and (reply := _SOLO_REPLY.search(before))):
                    parts[2 * i] = before[:reply.start(1)] + actor + " is the ACTIVE SPEAKER;" + before[reply.end(1):]
                    continue
                if (not active or active[1] not in cast or active[1] == actor or before.count("ACTIVE SPEAKER") != 1
                        or _HIDDEN_MOUTH.search(visible[4]) or _INSERT_SHOT.search(visible[4])):
                    continue
                if actor in cast:
                    prefix = before[:active.start()]
                    # 发言者和听者写反时，只移交紧邻发言的独立闭口指令，不改起幅和其他动作。
                    if verified_order and clear_cast:
                        prefix = re.sub(
                            r"(^|[.!?。！？\n]\s*)" + re.escape(actor) + r"(?=['’]s lips stay closed and jaw still\.\s*$)",
                            lambda match: match[1] + active[1], prefix,
                        )
                    parts[2 * i] = prefix + actor + before[active.end():]
                    continue
                # 明确只拍听者的反打，原话从画外传来。别把听者的 S 编号沿用给真正的发言者。
                if line.speaker not in known or _count_word(visible[1]) != len(cast):
                    continue
                line = line._replace(kind="offscreen")
                reaction = True
            after = parts[2 * i + 2]
            if not after.startswith(VOICEOVER_CLOSURE):
                parts[2 * i + 2] = VOICEOVER_CLOSURE + after.removeprefix(".")
            owner = line.speaker if line.kind != "broadcast" else ""
            number = audio.get(owner or "旁白")
            track = f" using <Audio {number}> for timbre only" if number else ""
            # 旧稿已写过闭口指令，音色却可能改过顺序或被移除。只重绑这句自动生成的音色标记。
            if _VOICEOVER_START in before:
                prefix, _, turn = before.rpartition(_VOICEOVER_START)
                turn = re.sub(r", audio only(?: using <Audio \d+> for timbre only)?,", f", audio only{track},", turn, count=1)
                if "says in an off-screen voiceover" not in turn:
                    turn = turn.rstrip(" :") + ", says in an off-screen voiceover: "
                parts[2 * i] = prefix + _VOICEOVER_START + turn
                continue
            sources = list(source_pattern.finditer(before))
            label = _AUDIO_ONLY[line.kind]
            tone = ""
            if sources:
                source = sources[-1]
                if source[1] and not reaction:
                    label += f" ({source[1]})"
                    voices[source[1]] = label
                tone = _VOICE_PREFIX.sub("", before[source.end():]).strip(" :")
                if re.search(r"\b(?:mouth|lips?|jaw|whispers?|speaks?|says|lip-sync)\b", tone, re.I):
                    tone = ""
                elif not tone and re.search(r"\bwhispers\s*[:：]\s*$", before, re.I):
                    tone = "in a whisper"
                before = before[:source.start()]
            elif verified_order and (short := compact_turn.search(before) or _SOLO_REPLY.search(before)):
                # 确认是心声等仅声音的句子时，消除紧邻它的无编号发言提示，保留前面的独立动作。
                before = before[:short.start(1)]
            delivery = {"inner": "private, close and dry, heard by the audience alone",
                        "broadcast": "filtered through a distant PA loudspeaker"}.get(line.kind, "off camera")
            if tone:
                delivery += ", " + tone
            parts[2 * i] = (
                before.rstrip() + _VOICEOVER_START +
                " Favor the eyes or hands, keeping mouths out of focus. No lip-sync, subtitles or written words.\n"
                f"{label}, audio only{track}, {delivery}, says in an off-screen voiceover: ")
        text = text.replace(shot, "".join(parts), 1)
    # 有些旧稿还在总述里把全段心声绑定到角色图片。只改声源，不删角色的动作描述。
    if voices and not any(line.kind == "dialogue" for _, group in groups for line in group):
        intro, head, rest = text.partition("[Shot 1]")
        intro = re.sub(face + r"\s*\((S\d+)\)", lambda m: voices.get(m[1], m[0]), intro)
        text = intro + head + rest
    return text


def bind_voice_references(text: str, refs: list[tuple[str, str]]) -> str:
    if not refs:
        return text
    first = (text or "").lstrip().partition("\n")[0]
    pictured = {name.strip(): int(num) for num, name in _CHAR_BIND.findall(first)} if _BIND_LINE.match(first) else {}

    def speaker(who: str) -> str:
        if (who or "").strip() in _NARRATOR_NAMES:
            return voice_label(who)
        number = pictured.get((who or "").strip())
        return f"<Picture {number}>" if number else who

    voice_tracks = set(re.findall(r"audio only using <Audio (\d+)>", text))
    text = add_bindings(text, [
        f"<Audio {i}> 是仅用于声音的音色参考，按逐句标注使用" if str(i) in voice_tracks else
        (f"<Audio {i}> 是画外旁白的音色参考（所有旁白都用这一个声音）" if who.strip() in _NARRATOR_NAMES
         else f"<Audio {i}> 是{who}" + (f"（{speaker(who)}）" if speaker(who) != who else "") + "的音色参考")
        for i, (who, _url) in enumerate(refs, 1)])
    # 11-25：音色参考样本是平读的试听音，只取音色；情绪和语调按每句台词的 delivery 走（用户：说话一点情绪都没有）
    return _insert_after_description(text, " ".join(
        f"<Audio {i}> sets timbre only. Voice-over never drives a visible mouth." if str(i) in voice_tracks else
        f"Only {speaker(who)} speaks using <Audio {i}>; never assign this voice to another character."
        for i, (who, _url) in enumerate(refs, 1)) + " " + VOICE_TIMBRE_ONLY)


def _norm(text: str) -> str:
    return re.sub(r"\s+", "", text or "")


def missing_dialogue(text: str, lines: list[str]) -> list[str]:
    spoken = _norm("".join(_spoken_words(text)))
    offsets: dict[str, int] = {}
    missing = []
    for line in lines:
        key = _norm(line)
        if not key:
            continue
        start = spoken.find(key, offsets.get(key, 0))
        if start < 0:
            missing.append(line)
        else:
            offsets[key] = start + len(key)
    return missing


_SYSTEM_ADDED = re.compile(
    r"Only [^\n;]{1,60}? speaks using <Audio \d+>; never assign this voice to another character\.|"
    r"At the cut, use <Picture \d+> for physical continuity only:[^\n]*?adding people\.")


def _system_added_chars(text: str) -> int:
    """提交时系统自动补的固定英文句（定妆图一人一份、台词不出字幕、音色只取音色、尾帧只作状态参考）的字数。"""
    fixed = sum(text.count(s) * len(s) for s in (CAST_SHEET_RULE, SPOKEN_LINE_RULE, NO_SUBTITLE_TAIL, VOICE_TIMBRE_ONLY))
    return fixed + sum(len(m.group(0)) for m in _SYSTEM_ADDED.finditer(text or ""))


def check_output(text: str, *, lines: list[str] | None = None, picture_count: int = 0) -> list[str]:
    """最低限度校验，只返回提醒，不抛错。写稿阶段 picture_count=0（正文应只用 @名称）。"""
    warnings: list[str] = []
    if not (text or "").strip():
        return ["英文稿为空"]
    header = is_header_format(text)
    if header:
        if "Closed Cast Lock" not in text:
            warnings.append("Scene Layout 缺少 Closed Cast Lock")
        if not re.search(r"\[Shot 1\]", text):
            warnings.append("缺少 [Shot N] 逐镜段落")
    elif picture_count and not text.lstrip().startswith("integrated_multimodal_description:"):
        for section in ("subject_definitions", "detailed_description"):
            if not re.search(rf"(?m)^{section}\s*:", text):
                warnings.append(f"缺少 {section} 段")
    missing = missing_dialogue(text, lines or [])
    if missing:
        warnings.append("原文台词没有逐字出现在 <d> 里：" + "；".join(missing)[:300])
    used = {int(n) for n in re.findall(r"<Picture (\d+)>", text)}
    if header and not picture_count and used:
        warnings.append("正文里写了 <Picture N>：写稿时只应使用 @名称，提交时系统会自动换成编号")
    else:
        over = sorted(n for n in used if n > picture_count or n < 1)
        if over:
            warnings.append(f"用到的 Picture 编号超出实际上传的 {picture_count} 张：" + "、".join(map(str, over)))
    body = text.lstrip()
    if _BIND_LINE.match(body):
        body = body.partition("\n")[2]
    if len(body) > LENGTH_WARN:
        added = _system_added_chars(body)
        sources = length_sources(body)
        warnings.append(f"英文稿 {len(body)} 字符，超过 {LENGTH_WARN}（未截断）"
                        + (f"；其中提交时系统补的固定说明约 {added} 字" if added else "")
                        + (f"；重复性的句子主要在：{sources}" if sources else ""))
    scene_line = re.search(r"(?m)^[ \t]*Scene[ \t]*[：:](.*)$", text)
    if scene_line and _SCENE_ELSEWHERE.search(scene_line.group(1)):
        warnings.append("Scene 行写了「实际在隔壁 / 别处」：这一段的场景素材和剧情地点对不上，建议补建这个地点的场景素材再重写")
    warnings += quality_hints(text)
    return warnings


# 11-25 打磨11：英文稿质量提醒（只提醒、不拦截）。只在 3 镜以上的平台头部格式稿里检查，短稿 / 老格式不提醒。
_SHOT_HEAD = re.compile(r"(?m)^\[Shot \d+\]")
_MOVE_WORDS = (
    r"(?:zoom(?:s|ing)?|push(?:es|ing)?|dolly|dollies|dollying) ?-?(?:in|out)\b|pull(?:s|ing)?[- ](?:out|back)\b|"
    r"(?:pan(?:s|ning)?|truck(?:s|ing)?) (?:left|right)\b|tilt(?:s|ing)? (?:up|down)\b|pedestal(?:s|ing)? (?:up|down)\b|"
    r"arc(?:s|ing)? (?:shot|around|left|right)\b|tracking shot|track(?:s|ing)? (?:with|alongside|behind)\b|"
    r"roll (?:counter)?clockwise\b|shake (?:slightly|strongly)\b|crane (?:up|down)\b")
_CAMERA_MOVE = re.compile(r"\b(?:" + _MOVE_WORDS + r")", re.IGNORECASE)
# 12 打磨：去掉会误算成情绪的词（tear = 撕口、beam = 光束、warmth = 暖光、relies 等），补常见的脸部 / 身体反应
_EMOTION_CUE = re.compile(
    r"\b(?:brows?|eyebrows?|frown\w*|scowl\w*|smil\w*|grin\w*|pout\w*|lips?(?!-sync)|purs\w*|mouth corners?|"
    r"corners? of (?:his|her|their) mouth|jaw|cheeks?|blush\w*|flush\w*|eyes? (?:widen|soften|brighten|glisten|crinkle|"
    r"narrow|light|well|shine|dart|flick|lower|drop|close|squeeze)\w*|eyelids?|squint\w*|glar\w*|wide-eyed|"
    r"gaze (?:softens|drops|lingers|darts|flicks|lowers|lifts|locks|hardens|falls)|blink\w*|breath\w*|exhal\w*|inhal\w*|"
    r"sigh\w*|gasp\w*|swallow\w*|gulp\w*|sniff\w*|sob\w*|(?<!the-)shoulders?(?![- ]shot)|nod\b|nods|nodd\w*|chuckl\w*|"
    r"laugh\w*|giggl\w*|hesitat\w*|trembl\w*|fidget\w*|wince\w*|flinch\w*|stiffen\w*|clench\w*|knuckles?|"
    r"freez\w*|clutch\w*|grip(?:s|ping|ped)?\b|tighten\w*|loosen\w*|slump\w*|defeat\w*|hop(?:e|es|ing|eful)\b|startl\w*|surpris\w*|relie(?:f|ved)|relax\w*|shy\w*|sheepish\w*|tentativ\w*|wary|worr\w*|grateful\w*|embarrass\w*|"
    r"nervous\w*|curious\w*|tender\w*|anxious\w*|uneas\w*|beaming|teary|tearful|tear-filled|tears (?:well|fill|roll|stream|gather)\w*)\b",
    re.IGNORECASE)
_ABSTRACT_EMOTION = re.compile(
    r"\b(?:heart-?warming|(?:touching|emotional|moving) (?:moment|scene|beat|atmosphere)|"
    r"(?:feels?|looks?|is|deeply) (?:touching|emotional|moving))\b", re.IGNORECASE)
_NUMBER_WORD = re.compile(
    r"\b(?:exactly|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|both|all|each|single|half|halves|"
    r"none|no|another|remaining|\d+)\b", re.IGNORECASE)
_COUNTED = re.compile(
    r"\b[Ee]xactly (two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|[2-9]|\d{2,})(?: [\w-]+){0,3}? "
    r"(@[^\s,.;:!?，。；：、)）]+|<Picture \d+>)")
_OFFSCREEN_LONG = 90
_NUMBERS = {"zero": 0, "no": 0, "one": 1, "a": 1, "single": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
            "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11, "twelve": 12}
_EMPTY_SHOT = re.compile(r"\b(?:zero people|no (?:one|people|person|human)\b[^.\n]{0,20}\bvisible|nobody\b[^.\n]{0,20}\bvisible)",
                         re.IGNORECASE)
# 「Exactly two people are visible: @A and @B.」；也认「exactly three authorized characters are visible」这类写法
_HEADCOUNT = re.compile(r"\b(?:exactly|only)\s+(\w+)\s+(?:[\w-]+\s+){0,2}(people|persons?|human beings?|humans?|characters?|"
                        r"figures?|entities|entity|beings?|creatures?|animals?|groups?)\b([^.\n]{0,40}?)"
                        r"\b(?:visible|in (?:the )?frame|on[- ]screen)\b\s*(?::\s*([^.;\n]*))?", re.IGNORECASE)
_HUMAN_NOUN = re.compile(r"people|persons?|human beings?|humans?", re.IGNORECASE)
_CAST_LOCK = re.compile(r"Closed Cast Lock:\s*Exactly (\w+) unique human beings?", re.IGNORECASE)
_NAME_TOKEN = re.compile(r"@[^\s,.;:!?，。；：、)）]+|<Picture \d+>")
# 没台词的镜头里写「欲言又止 / 嘴唇开合 / 默念」会被视频模型当成说话口型，还可能配出人声
_FAKE_SPEECH = re.compile(
    r"\b(?:as if (?:about )?to speak|about to speak|(?:starts?|begins?) to speak|mouths? (?:the |a |some |silent )?words?|"
    r"mouths? (?:something|silently)|lips? (?:move|moving|form|forming) (?:silently|soundlessly|as if|words?)|"
    r"(?:lips?|mouth) (?:parting|opening) and closing|(?:lips?|mouth) (?:part|open)s? and close|mutter\w*)\b", re.IGNORECASE)
_SPEECH_CONTEXT = re.compile(r"<d>|\bsays?\b|\bspeaks?\b|\basks?\b|\bdialogue\b|\bnarrat\w*|\bvoice\b|\bLip-sync\b", re.IGNORECASE)
_SETTLE = re.compile(r"\b(?:settl\w*|halts?\b|stops?\b|comes? to (?:a )?(?:rest|stop|halt)|locks? off|"
                     r"holds? (?:on|steady|still|there|for|the (?:final|last|end))|lands? on|ends? on)", re.IGNORECASE)
_END_FRAMING = re.compile(r"\bto (?:a|an|the) [\w -]{0,30}?(?:shot|close-up|closeup|framing|two-shot|profile)\b", re.IGNORECASE)
_INSERT_SHOT = re.compile(r"\binsert\b|\bhands? (?:and [\w ]{1,12} )?only\b|\bhands-only\b", re.IGNORECASE)


def _shots(text: str) -> list[tuple[str, str]]:
    heads = list(_SHOT_HEAD.finditer(text or ""))
    out = []
    for i, m in enumerate(heads):
        end = heads[i + 1].start() if i + 1 < len(heads) else len(text)
        tail = re.search(r"(?m)^(?:overall_soundscape|non_diegetic_music)\s*:", text[m.start():end])
        body = text[m.start(): m.start() + tail.start()] if tail else text[m.start():end]
        out.append((m.group(0)[1:-1], body))
    return out


_ACTIVE_FACE = re.compile(r"(<Picture \d+>)(?: \((S\d+)\))? is the ACTIVE SPEAKER\b", re.I)
_HIDDEN_MOUTH = re.compile(r"['’]s (?:hand|arm|forearm|shoulder|back)\b|\bback of (?:the )?head\b", re.I)
_LIPS_CLOSE = re.compile(r"\s*[.!?。！？]?\s*(?:His|Her|(<Picture \d+>)['’]s) lips close\b", re.I)


def pin_speaking_turns(text: str, refs: list[tuple[str, str]], *, first_frame: bool = False) -> str:
    """只在提交稿中强化明确的发言，不从出场顺序、S 编号或台词内容猜人。"""
    first = text.lstrip().partition("\n")[0]
    cast = {name.strip(): f"<Picture {num}>" for num, name in _CHAR_BIND.findall(first)}
    if not cast:
        return text
    audio = {cast[who.strip()]: i for i, (who, _) in enumerate(refs, 1) if who.strip() in cast}
    # 模型给两个人复用 S 编号、或给同一人换号时，以角色图和实际上传的音色为准。
    faces_by_id: dict[str, set[str]] = {}
    ids_by_face: dict[str, set[str]] = {}
    for face, number in _ACTIVE_FACE.findall(text):
        if number:
            faces_by_id.setdefault(number, set()).add(face)
            ids_by_face.setdefault(face, set()).add(number)
    for shot_name, shot in _shots(text):
        parts = re.split(r"(<d>[^<]+</d>)", shot)
        cues = parts[:-1:2]
        if not cues or len(cues) != shot.count("</d>"):
            continue
        visible = _HEADCOUNT.search(cues[0])
        if not visible or not visible[4]:
            continue
        people = set(_NAME_TOKEN.findall(visible[4])) & set(cast.values())
        # 只跳过已按原稿校准、前后都有闭口指令的画外句。另一句仍需绑定脸和音色。
        spoken = [(i, before) for i, before in enumerate(cues)
                  if not (before.rstrip().endswith("says in an off-screen voiceover:")
                          and parts[2 * i + 2].startswith(VOICEOVER_CLOSURE))]
        if not spoken:
            continue
        handoff = len(cues) > 1
        clear_cast = (_count_word(visible[1]) == len(people) and not _HIDDEN_MOUTH.search(visible[4])
                      and not _INSERT_SHOT.search(visible[4]))
        if handoff and not clear_cast:
            continue
        previous = None
        for i, before in spoken:
            marker = _ACTIVE_FACE.search(before)
            if not marker or before.upper().count("ACTIVE SPEAKER") != 1 or re.search(
                    r"voice[- ]?over|narrat\w*|inner (?:voice|monologue)|off[- ]?screen", before[marker.start():], re.I):
                break
            speaker = marker[1]
            if speaker not in people or _HIDDEN_MOUTH.match(visible[4].partition(speaker)[2]):
                break
            if previous and previous[0] == i - 1:
                closed = _LIPS_CLOSE.match(before)
                if speaker == previous[1] or not closed or (closed[1] and closed[1] != previous[1]):
                    break
            previous = (i, speaker)
            voice = f" using <Audio {audio[speaker]}>" if speaker in audio else ""
            number = marker[2]
            consistent = number and len(faces_by_id[number]) == len(ids_by_face[speaker]) == 1
            role = f"{number}, " if consistent else ""
            scope = "for this line" if handoff else "in this shot"
            turn = f"Only {speaker} speaks and lip-syncs{voice} {scope} ({role}ACTIVE SPEAKER)"
            # 旧稿的单人对白常从手部上摇，开口时脸还在画外。仅改提交稿，保留动作与道具。
            if (_count_word(visible[1]) == 1 and len(people) == 1
                    and not (shot_name == "Shot 1" and (first_frame or "是开场接戏帧" in first))
                    and not _INSERT_SHOT.search(before) and not re.search(r"over.the.shoulder|\bOTS\b", before, re.I)):
                move = "Slow Push In from a medium shot to chest-up, keeping the full face in view"
                before = re.sub(
                    r"\b(?:slow )?tilt up from ([^.\n]+?) to ((?:his|her|the) [^.\n]+)\.",
                    move + r". Frame \1 and \2 together.", before, flags=re.I,
                )
                before = re.sub(r"\b(?:slow )?tilt up from ", move + " above ", before, flags=re.I)
                before = re.sub(r"\b(?:slow )?tilt up (?=as |with )", move + " ", before, flags=re.I)
            if clear_cast and len(people) > 1:
                listeners = []
                # 只替换明确属于本句听者的说话动作，保留视线、肢体动作和原台词。
                for listener in sorted(people - {speaker}):
                    quiet = f"{listener}'s lips stay closed and jaw still"
                    movement = re.escape(listener) + (
                        r"(?:['’]s (?:mouth (?:closes|opens)|lips part|jaw (?:tightens|works))"
                        r"(?:, (?:his|her) jaw works)?(?: once)?| opens (?:his|her|their) mouth to speak"
                        r"| mouths (?:the |some )?words)\b")
                    before = re.sub(movement, quiet, before, flags=re.I)
                    if quiet not in before:
                        listeners.append(listener)
                if len(listeners) == 1:
                    turn = f"{listeners[0]}'s lips stay closed and jaw still. {turn}"
                elif listeners:
                    who = ", ".join(listeners[:-1]) + " and " + listeners[-1]
                    turn = f"{who} keep lips closed and jaws still during this line. {turn}"
            parts[2 * i] = _ACTIVE_FACE.sub(turn, before, count=1)
        else:  # 任一句归属不明则整镜保留原文。
            text = text.replace(shot, "".join(parts), 1)
    return text


def _count_word(word: str) -> int | None:
    word = (word or "").strip().lower()
    return int(word) if word.isdigit() else _NUMBERS.get(word)


def _header_names(text: str, field: str) -> list[str]:
    m = re.search(rf"(?m)^{field}[ \t]*[：:][ \t]*(.*)$", text or "")
    if not m:
        return []
    items = [item.strip() for item in re.split(r"[,，、;；]", m.group(1)) if item.strip()]
    return [item for item in items if item.lower() not in {"n/a", "none", "无"}]


def omit_unseen_cast(text: str, names: set[str]) -> str:
    """只移除角色表中完整命中的画外角色，镜头内的声音归属和原话留给配音步骤。"""
    if not names:
        return text
    cast = _header_names(text, "Characters")
    keep = [item for item in cast if item.removeprefix("@") not in names]
    if keep == cast:
        return text
    return re.sub(r"(?m)^(Characters[ \t]*[：:])[^\r\n]*",
                  lambda m: m[1] + " " + (", ".join(keep) or "N/A"), text, count=1)


def _non_human_only(body: str) -> bool:
    """本镜人数名单只有动物 / 虫群 / 怪物这类非人对象（没有人脸可写表情）。"""
    nouns = [m.group(2).lower() for m in _HEADCOUNT.finditer(body)]
    return bool(nouns) and not any(_HUMAN_NOUN.fullmatch(n) or n.startswith(("character", "figure")) for n in nouns)


def cast_hints(text: str, shots: list[tuple[str, str]] | None = None) -> list[str]:
    """人数锁（防克隆）：只报确定的矛盾——Characters 人数和 Closed Cast Lock 对不上、某镜写的人数超过总人数、
    某镜名单里的名字比写的人数多。缺人数名单的提醒放在 quality_hints（3 镜以上才查）。"""
    hints: list[str] = []
    shots = _shots(text) if shots is None else shots
    lock = _CAST_LOCK.search(text or "")
    total = _count_word(lock.group(1)) if lock else None
    characters = _header_names(text, "Characters")
    # Characters 可以多于人数（动物、影子、怪物这类非人角色也列在里面），只有比人数少才一定是漏了
    if total is not None and characters and len(characters) < total:
        hints.append(f"Characters 只列了 {len(characters)} 个，Closed Cast Lock 写的是 {total} 人（人数锁要一致）")
    over, crowded = [], []
    for name, body in shots:
        for m in _HEADCOUNT.finditer(body):
            n = _count_word(m.group(1))
            if n is None:
                continue
            if total is not None and n > total and _HUMAN_NOUN.fullmatch(m.group(2)):
                over.append(name)
            listed = len(set(_NAME_TOKEN.findall(m.group(4) or "")))
            if listed > n:
                crowded.append(name)
    if over:
        hints.append("这些镜头写的可见人数超过 Closed Cast Lock 总人数：" + "、".join(dict.fromkeys(over)))
    if crowded:
        hints.append("这些镜头人数名单里的名字比写的人数多：" + "、".join(dict.fromkeys(crowded)))
    return hints


def quality_hints(text: str) -> list[str]:
    """情绪、运镜、可数物、画外人物、服装锁重复、人数锁、无台词张嘴、末镜收尾这几类提醒（第 6 / 12 / 17 / 18 / 19 条）。"""
    if not is_header_format(text):
        return []
    shots = _shots(text)
    hints = cast_hints(text, shots)
    if len(shots) < GROUP_MIN_SHOTS:
        return hints
    n = len(shots)
    moving = [name for name, body in shots if _CAMERA_MOVE.search(body)]
    static = [name for name, body in shots if "Static Shot" in body and name not in moving]
    if len(static) * 2 > n:
        hints.append(f"Static Shot 占 {len(static)}/{n} 个镜头，超过一半（第 19 条）")
    if len(moving) * 2 < n:
        hints.append(f"有运镜的镜头只有 {len(moving)}/{n} 个（第 19 条要求至少一半）")
    empty = {name for name, body in shots if _EMPTY_SHOT.search(body) or _non_human_only(body)}
    flat = [name for name, body in shots if name not in empty and not _EMOTION_CUE.search(body)]
    if flat:
        hints.append("这些镜头没写看得见的表情 / 呼吸 / 肩手反应：" + "、".join(flat) + "（第 18 条）")
    if "Emotional arc" not in text and len(empty) < n:
        hints.append("总述里没写 Emotional arc（第 18 条）")
    abstract = sorted({m.group(0).lower() for m in _ABSTRACT_EMOTION.finditer(text)})
    if abstract:
        hints.append("用了抽象情绪词：" + "、".join(abstract) + "（第 18 条，改成具体表情）")
    people = {name for name in _header_names(text, "Characters")}
    counted = [name for name in dict.fromkeys(m.group(2) for m in _COUNTED.finditer(text)) if name not in people]
    for name in counted:
        miss = []
        for shot, body in shots:
            spots = [m.start() for m in re.finditer(re.escape(name), body)]
            if spots and not any(_NUMBER_WORD.search(body[max(0, pos - 45):pos]) for pos in spots):
                miss.append(shot)
        if miss:
            hints.append(f"{name} 在 " + "、".join(miss) + " 没写数量（第 17 条：可见时写 exactly N）")
    long_off = [name for name, body in shots
                if any("off-screen" in s and len(s) > _OFFSCREEN_LONG and not _SPEECH_CONTEXT.search(s)
                       for s in re.split(r"(?<=[.;])\s+", body))]
    if long_off:
        hints.append("画外人物写得太长：" + "、".join(long_off) + "（第 6 条：一句短语带过）")
    outfit = len(re.findall(r"no outfit change", text, re.IGNORECASE))
    if outfit > 1:
        hints.append(f"服装锁写了 {outfit} 次（第 12 条：全段只写一次）")
    no_count = [name for name, body in shots if name not in empty and not _HEADCOUNT.search(body)]
    if no_count:
        hints.append("这些镜头没写本镜人数名单（Exactly N people are visible: …）：" + "、".join(no_count) + "（第 6 条）")
    fake = [name for name, body in shots if "<d>" not in body and _FAKE_SPEECH.search(body)]
    if fake:
        hints.append("这些没台词的镜头写了张嘴 / 欲言又止，可能被当成说话：" + "、".join(fake) + "（第 18 条）")
    last_name, last_body = shots[-1]
    lock = _CAST_LOCK.search(text)
    if _INSERT_SHOT.search(last_body) and (lock is None or (_count_word(lock.group(1)) or 0) >= 1):
        hints.append(f"最后一个镜头（{last_name}）是插入特写，下一段接尾帧时开场只剩手或物件（第 19 条）")
    elif _CAMERA_MOVE.search(last_body) and not _SETTLE.search(last_body) and not _END_FRAMING.search(last_body):
        hints.append(f"最后一个镜头（{last_name}）有运镜，但没写结束前停稳（第 19 条）")
    return hints


# 11-27：写稿模型发现场景图和剧情地点不一致时会在 Scene 行补一句解释（第 1 集 15：@后厨储物区 … takes place in the adjoining dining room）
_SCENE_ELSEWHERE = re.compile(
    r"\b(?:adjoining|adjacent|takes? place in|platform binding|next door|instead of|rather than)\b", re.IGNORECASE)


# 11-25 打磨11：【前面分镜】只给 Style + 最后一个镜头。整段旧稿（两段约 1.6 万字）会被模型当范文照抄篇幅和全程 Static Shot。
_PREV_LABEL = re.compile(r"(?m)^（片段 \d+）[ \t]*\n")
PREVIOUS_NOTE = "（节选：每段只保留 Style 和最后一个镜头，用来接人物物品状态、保持同一套 Cinematic approach；篇幅和句式不要照抄。）"


def _condense_one(body: str) -> str:
    if not is_header_format(body):
        return body
    shots = _shots(body)
    if not shots:
        return body
    style = re.search(r"(?m)^Style\s*[：:].*$", body)
    parts = ([style.group(0).strip()] if style else []) + [shots[-1][1].strip()]
    return "\n".join(parts)


def condense_previous(text: str) -> str:
    value = (text or "").strip()
    if not value or value == "无":
        return text
    labels = list(_PREV_LABEL.finditer(value))
    if labels:
        chunks = [(m.group(0).strip(), value[m.end():(labels[i + 1].start() if i + 1 < len(labels) else len(value))].strip())
                  for i, m in enumerate(labels)]
        lead = value[:labels[0].start()].strip()
    else:
        chunks, lead = [("", value)], ""
    out, changed = [], False
    for label, body in chunks:
        short = _condense_one(body)
        if short != body:
            changed = True
            label = label.replace("）", " 节选）") if label else ""
        out.append((label + "\n" + short).strip())
    if not changed:
        return text
    return "\n\n".join(part for part in (PREVIOUS_NOTE, lead, *out) if part)


# 11-25 打磨13：超长提醒指出篇幅主要花在哪几类重复句上（只统计、不改稿，结果只进日志 / 提醒原文）
_SENT_SPLIT = re.compile(r"(?<=[.;!?])\s+")
_LB_OFFSCREEN = re.compile(r"\boff-screen\b", re.IGNORECASE)
_LB_POSE = re.compile(
    r"\b(?:remains?|remaining|still|stays?|continues? to (?:sit|stand|lie|kneel))\b[^.;]{0,60}?"
    r"\b(?:seated|sitting|standing|lying|prone|kneeling|crouch\w*|perched|planted|facing)\b|"
    r"\bboth (?:feet|boots|shoes) (?:planted|flat)\b|\bhips? (?:on|against)\b|\bweight (?:fully )?(?:supported|resting)\b",
    re.IGNORECASE)
_LB_SILENT = re.compile(
    r"\b(?:visually silent|zero speech|no speech-related|lips? stays? closed|mouths? stays? closed|"
    r"no intelligible speech|no (?:human )?lip-sync|Lip-sync: None)\b", re.IGNORECASE)
_LB_LABELS = (("offscreen", "画外人物"), ("pose", "站位姿态复述"), ("silent", "不说话口型说明"),
              ("headcount", "人数名单"), ("outfit", "服装锁"), ("system", "系统补的固定说明"))


def length_breakdown(text: str) -> dict[str, int]:
    """打磨13：英文稿里几类「重复性」句子各占多少字（只统计、不改稿），给超长提醒指出主要来源。

    - offscreen：写画外人物的句子（画外说话人那句不算，按规则就该写清）；
    - pose：Shot 2 起复述可见人物站位 / 姿态的句子（Shot 1 本来就要写全，不算）；
    - silent：逐镜重复的「不说话、嘴不动」说明；
    - headcount：每镜人数名单 + no one else；outfit：服装锁；system：提交时系统补的固定英文。
    同一句只算进第一个命中的类别。"""
    out = {key: 0 for key, _label in _LB_LABELS}
    value = text or ""
    if not value.strip():
        return out
    for index, (_name, body) in enumerate(_shots(value)):
        for sentence in _SENT_SPLIT.split(body):
            s = re.sub(r"^\[Shot \d+\]\s*", "", sentence.strip())
            if not s:
                continue
            if _LB_OFFSCREEN.search(s) and not _SPEECH_CONTEXT.search(s):
                out["offscreen"] += len(s)
            elif _LB_SILENT.search(s):
                out["silent"] += len(s)
            elif index > 0 and _LB_POSE.search(s):
                out["pose"] += len(s)
            elif _HEADCOUNT.search(s) or re.search(r"\bno one else\b", s, re.IGNORECASE):
                out["headcount"] += len(s)
            elif re.search(r"no outfit change", s, re.IGNORECASE):
                out["outfit"] += len(s)
    out["system"] = _system_added_chars(value)
    return out


def length_sources(text: str, *, minimum: int = 200, limit: int = 3) -> str:
    """超长提醒的后半句：「主要在：画外人物约 520 字、站位姿态复述约 430 字」；都不多时返回空串。"""
    counts = length_breakdown(text)
    labels = dict(_LB_LABELS)
    # 人数名单按第 6 条永远保留、系统补的句子不是模型写的，都不算「可以省」的来源
    top = sorted(((n, key) for key, n in counts.items() if key not in ("system", "headcount") and n >= minimum),
                 reverse=True)[:limit]
    return "、".join(f"{labels[key]}约 {n} 字" for n, key in top)


# 11-27：有定妆图的角色，描述里的服装句不再发给写稿模型（文字和定妆图常对不上，以图为准）
_COSTUME_WORDS = re.compile(
    r"穿|着装|服装|衣着|服饰|外套|大衣|风衣|夹克|西装|衬衫|衬衣|T恤|毛衣|卫衣|马甲|背心|上衣|长衫|短褂|褂|袍|裤|裙|鞋|靴|袜|领带|围巾|制服|大褂|工装|校服|旗袍|汉服"
)


def strip_costume(desc: str) -> str:
    """去掉外貌描述里讲衣服的分句（「性格：」之后不动）；配饰（戒指、眼镜）不含服装词的保留。"""
    value = desc or ""
    cut = value.find("性格")
    head, tail = (value[:cut], value[cut:]) if cut >= 0 else (value, "")
    parts = re.split(r"([，,。；;])", head)
    out: list[str] = []
    for i in range(0, len(parts), 2):
        seg = parts[i]
        sep = parts[i + 1] if i + 1 < len(parts) else ""
        if seg.strip() and _COSTUME_WORDS.search(seg):
            if sep in "。；;" and out and out[-1] in "，,":
                out[-1] = sep
            continue
        out += [seg, sep]
    return "".join(out) + tail


# 11-27：Scene 头部要点名本片段的 @场景（第 2 集 07 写成「Open wooden doorway…」，场景图没绑上，成片跑到医院）
_SCENE_LINE = re.compile(r"(?m)^([ \t]*Scene[ \t]*[：:])[ \t]*(.*)$")


def ensure_scene_mention(text: str, scene_names: list[str]) -> str:
    """Scene 行里没有任何本片段场景的 @名称时，把第一个场景补到行首，原来的描述留在后面。"""
    names = [n for n in dict.fromkeys(scene_names or []) if n]
    if not names or not text:
        return text
    m = _SCENE_LINE.search(text)
    if m is None:
        return text
    rest = m.group(2).strip()
    if any(f"@{n}" in rest for n in names):
        return text
    line = f"{m.group(1)}@{names[0]}" + (f" — {rest}" if rest and rest.upper() not in ("N/A", "NONE", "无") else "")
    return text[:m.start()] + line + text[m.end():]


# 11-27：场次行（「城南老街区，陈磊出租屋，夜，内景。」「2-3 出租屋 夜 内」）只写在一场的第一个分镜里，
# 后面的片段拿不到时间和内外景，第 2 集 08 原文是夜里、成片成了大白天。写稿时从本场场次行补进卡片头。
_TIME_WORDS = "深夜|夜晚|夜里|夜间|夜景|晚上|夜|凌晨|清晨|早晨|晨|上午|中午|正午|午后|下午|傍晚|黄昏|日落|昏|白天|白昼|白日|日间|日景|日|(?i:day|night)"
_HEADING_SEP = r"[，,、\s｜|/／·・]"
SCENE_TRANSITION = r"(?:转场|换场|场景切换)[ \t]*(?:至|到|[：:】\]])[ \t]*"
_HEADING = re.compile(
    rf"(?:^|{_HEADING_SEP})(?P<time>{_TIME_WORDS}){_HEADING_SEP}+(?:内|外)景?(?={_HEADING_SEP}|[；;]|$)"
    rf"|(?:^|{_HEADING_SEP})(?:内|外)景?{_HEADING_SEP}+(?P<time2>{_TIME_WORDS})(?={_HEADING_SEP}|[；;]|$)"
    rf"|[｜|/／·・]\s*(?P<time3>{_TIME_WORDS})$"
)


def scene_heading_parts(body: str | None) -> tuple[str, str, str]:
    """场次行、具体地点、时段。补写场次和选场景图共用同一处判断。"""
    first = (body or "").strip().split("\n", 1)[0]
    first = re.sub(r"^[\s△▲【\[]*", "", first)
    original = re.split(r"[。！？!?]", first, maxsplit=1)[0][:80].strip(" 】]")
    original = re.sub(r"^(转场|换场|场景切换)[】\]]\s*[：:]?\s*(?:[到至]\s+)?", r"\1：", original)
    original = re.sub(r"^场景[】\]]\s*[：:]?\s*", "场景：", original)
    sentence = re.sub(r"^(?:场景(?:名称|名)?[：:]|\d+\s*[-－—–]\s*\d+\s+)\s*", "", original)
    transition = re.match(SCENE_TRANSITION, sentence)
    if transition:
        sentence = sentence[transition.end():].lstrip("：: ")
    m = _HEADING.search(sentence)
    if transition and not m:
        # 「△ 转场到机场，旅客起身」同样划分新场次，动作留在原分镜。
        place = re.split(r"[，,；;]", sentence, maxsplit=1)[0].strip()
        title = re.split(r"[，,；;]", original, maxsplit=1)[0].strip()
        if re.fullmatch(_TIME_WORDS, place):
            return title, "", place
        if not place or re.match(r"淡入|淡出|叠化|溶解|黑场|黑屏|白场|闪白|硬切|划变|镜头|特写|近景|远景", place):
            return "", "", ""
        return title, place, ""
    if not m or re.search(r"[：:]", sentence[:m.start()]):
        return "", "", ""
    # 「城南老街区，出租屋，夜，内景」取最后一级；「夜 内 出租屋」取后面的地点。
    prefix = sentence[:m.start()].rstrip(" ，,、｜|/／·・")
    place = re.split(r"[，,、]", prefix)[-1] if prefix else sentence[m.end():].strip(" ，,、｜|/／·・")
    title = original.removesuffix(sentence[m.end():]) if prefix else original
    return title, place.strip(), m["time"] or m["time2"] or m["time3"]


def scene_heading(body: str | None) -> str:
    return scene_heading_parts(body)[0]


# 11-28：剧本里写了「换了 / 换上 / 换成 / 改穿」衣服的角色（只看有定妆图的角色名出现在同一句里）
_COSTUME_CHANGE = re.compile(r"换了|换上|换成|改穿|换下|脱下[^。]{0,8}换")


def costume_change_names(bodies: list[str], names: list[str]) -> list[str]:
    out: list[str] = []
    for body in bodies or []:
        for sentence in re.split(r"[。！？!?\n]", body or ""):
            if not _COSTUME_CHANGE.search(sentence) or not _COSTUME_WORDS.search(sentence):
                continue
            for name in names or []:
                if name and name in sentence and name not in out:
                    out.append(name)
    return out


# ===================== 12-09：写稿自动返修 =====================
# 以前写完稿只有「台词没写全」会自动补写一次，其余问题只在看板上提醒、照样拿去出片。出片一段要开云机跑约 10 分钟，
# 比多写一次稿贵得多，所以把「确定会出错、模型照着提示能改对」的问题挑出来（下面 repair_issues），
# 发现了就把问题清单发回写稿模型返修 1 次（总调用次数和原来一样最多 2 次），返修后问题更多就保留原稿。
# 只查高确定性的硬伤；运镜比例、表情这类风格建议仍然只提醒（quality_hints）。

# 有定妆图的角色写了具体衣物（第 5 条）：成片会按文字穿、和定妆图对不上，接尾帧的后续片段跟着错（维度囚笼陈磊 T 恤牛仔裤）
_GARMENT = re.compile(
    r"\b(?:(?:trench|over|rain|lab|wool|leather|denim|padded|down|pea|duffle)[- ]?coats?|coats?|jackets?|blazers?|parkas?|"
    r"cardigans?|sweaters?|jumpers?|hoodies?|sweatshirts?|(?:t|tee)[- ]shirts?|tees\b|shirts?|blouses?|tank tops?|crop tops?|"
    r"vests?|waistcoats?|jeans|trousers|pants|slacks|shorts|skirts?|dress(?:es)?\b|gowns?|robes?|cloaks?|capes?|hanfu|qipao|"
    r"cheongsams?|uniforms?|suits?\b|tuxedos?|overalls|aprons?|scrubs|kimonos?|sneakers|trainers|boots|loafers|sandals|"
    r"shoes|high heels|neckties?|bow ties?|cross-collar|stand-up collar|mandarin collar)", re.IGNORECASE)
# 帽子 / 雨衣 / 围巾不算：第 8 条本来就要求写「进门摘下帽子、收起雨衣」这类动作
# 只算「描述穿着」的句子：有穿戴动词，或衣物前面紧挨着颜色 / 材质 / 长短这类形容词（「拉紧外套」这种动作不算）
_WEAR_VERB = re.compile(r"\b(?:wear\w*|dressed|clad|attire|garbed|sporting|outfitted)\b|\bin (?:a|an|his|her|their)\b",
                        re.IGNORECASE)
_GARMENT_ADJ = re.compile(
    r"\b(?:black|white|gr[ae]y|dark|light|pale|navy|blue|red|crimson|green|brown|beige|khaki|cream|charcoal|olive|tan|"
    r"ivory|indigo|vermilion|faded|worn|old|new|long|short|full-length|knee-length|ankle-length|cropped|loose|fitted|"
    r"baggy|wool(?:en)?|cotton|linen|silk(?:en)?|leather|denim|plaid|striped|checked|floral|padded|quilted|button-up|"
    r"crew-neck|v-neck|hooded|sleeveless|cross-collar|high-collared|white-collared)\b(?:[ ,-]+\w+){0,2}?[ -]+$", re.IGNORECASE)
# 路人 / 没建素材的人物（第 7 条要写服色和 not a duplicate of @名称）
_EXTRA_PERSON = re.compile(
    r"not a duplicate|\b(?:a|an|another|the other|one|two|three|several|some)\s+(?:[\w-]+\s+){0,3}?(?:man|men|woman|women|"
    r"person|people|boy|girl|child|children|kid|clerk|shopkeeper|vendor|passers?-?by|stranger|customer|worker|nurse|"
    r"doctor|guard|officer|driver|waiter|waitress|elder|figure|extra|paramedic|attendant)s?\b", re.IGNORECASE)
_WEAR_PRONOUN = re.compile(r"\b(?:he|his|him|she|her|hers|they|their|them)\b", re.IGNORECASE)
_AT_NAME = re.compile(r"@([^\s,.;:!?，。；：、)）’'\"]+)")
_SENT_BREAK = re.compile(r"(?<=[.!?;])\s+|\n+")
# 服装锁那一句本身（「same outfit as in the character reference」）不算写衣物
_COSTUME_LOCK_SENT = re.compile(
    r"\b(?:same outfit|outfit (?:lock|stays|remains)|no outfit change|costume lock|exactly as (?:shown )?in (?:the |his |her |their )?"
    r"(?:character )?reference|as (?:shown )?in (?:the |his |her |their )?character reference)\b", re.IGNORECASE)
_CJK_RUN = re.compile(r"[\u4e00-\u9fff]+")
# 「the sign reads "…"」「labeled '…'」这类写进画面的文字
_LETTERING = re.compile(
    r"\b(?:reads?|reading|says|saying|spells?|spelling|written|printed|painted|engraved|inscribed|inscription|lettered|"
    r"labell?ed|titled|the (?:words?|characters?|text|name))\b[^.\n]{0,24}?[\"“「『'‘]([^\"”」』'’\n]{1,40})[\"”」』'’]",
    re.IGNORECASE)
_DURATION_LINE = re.compile(r"(?m)^[ \t]*Duration[ \t]*[：:][ \t]*(\d+(?:\.\d+)?)")
_SHOT_CUT = re.compile(r"^\[Shot \d+\]\s+At\s+(\d{1,3}):(\d{2}(?:\.\d+)?)(?=[,，\s]|$)", re.I)


def _shot_cut_issue(shots: list[tuple[str, str]], duration: float, durations: list[float]) -> str:
    """只核对镜头开头明确写出的切点。首镜从零开始，旧稿未标时的镜头不推算。"""
    planned = _planned_cuts(durations)
    if len(durations) != len(shots) or round(sum(durations), 2) != round(duration, 2):
        planned = []
    previous = 0.0
    shifted = []
    for index, (name, body) in enumerate(shots[1:]):
        match = _SHOT_CUT.match(body)
        if not match:
            continue
        seconds = float(match[2])
        cut = int(match[1]) * 60 + seconds
        if seconds >= 60 or cut <= previous or (duration > 0 and cut >= duration):
            return (f"[{name}] 的切点 {match[1]}:{match[2]} 无效。按分镜卡累计时长写切点，"
                    "从 00:00 起严格递增，最后一镜须在片段结束前开始，保留原镜头和台词顺序。")
        previous = cut
        # 旧稿仅写到整秒时不推断偏差。精确切点允许半秒内的取整和节奏微调。
        if planned and "." in match[2] and abs(round(cut * 1000) - planned[index]) > 500:
            shifted.append(f"[{name}] {match[1]}:{match[2]} 改为 {_cut_stamp(planned[index])}")
    if shifted:
        return "镜头切点偏离分镜卡，请恢复各镜头的时间，保留台词和动作顺序：" + "；".join(shifted)
    return ""


def _costume_mentions(text: str, pictured, characters) -> dict[str, list[str]]:
    """有定妆图的角色在 Scene Layout / [Shot N] 里被写了哪些衣物：{镜头: [衣物词]}。

    只认两种说法：句子里点了有定妆图的 @角色；或句子没点名、用 he/she/their 指代，而这一镜出场的角色全都有定妆图
    （没定妆图的路人按第 7 条本来就要写服色，不算）。"""
    pictured = {str(x) for x in (pictured or []) if x}
    characters = {str(x) for x in (characters or []) if x} | pictured
    out: dict[str, list[str]] = {}
    if not pictured or not is_header_format(text):
        return out
    sections = []
    layout = re.search(r"(?m)^[ \t]*Scene Layout[ \t]*[：:](.*)$", text)
    if layout:
        sections.append(("Scene Layout", layout.group(1)))
    sections += _shots(text)
    for name, body in sections:
        cast = set(_AT_NAME.findall(body)) & characters
        for sentence in _SENT_BREAK.split(body):
            if _COSTUME_LOCK_SENT.search(sentence) or _EXTRA_PERSON.search(sentence):
                continue
            wear = bool(_WEAR_VERB.search(sentence))
            found = [m.group(0).lower() for m in _GARMENT.finditer(sentence)
                     if wear or _GARMENT_ADJ.search(sentence[max(0, m.start() - 40):m.start()])]
            if not found:
                continue
            named = set(_AT_NAME.findall(sentence)) & characters
            if named & pictured or (not named and _WEAR_PRONOUN.search(sentence) and cast and cast <= pictured):
                out.setdefault(name, [])
                out[name] += [g for g in found if g not in out[name]]
    return out


def _unsourced_text(text: str, source: str) -> list[tuple[str, str]]:
    """[Shot N] 里写进画面、但分镜原文里没有的文字（第 21 条）：中文字（@名称、<d> 台词除外）和引号里的招牌字。
    原文要求出现的字（日记上浮出的「明天九点，你会遇见她。」）照常保留，不算。"""
    src = _norm(source or "")
    out: list[tuple[str, str]] = []
    for name, body in _shots(text):
        plain = _AT_NAME.sub(" ", re.sub(r"<d>.*?</d>", " ", body, flags=re.DOTALL))
        bad = [run for run in _CJK_RUN.findall(plain) if _norm(run) not in src]
        bad += [m.group(1) for m in _LETTERING.finditer(plain)
                if not _CJK_RUN.search(m.group(1)) and _norm(m.group(1)) not in src]
        for snippet in dict.fromkeys(bad):
            out.append((name, snippet[:30]))
    return out


def _turn_issue(text: str, shots: list[tuple[str, str]], lines: list[str],
                source: str | list[str], names: set[str]) -> str:
    """逐镜剧本可检查台词切点。只有整段原文的旧稿仍按整段核对。"""
    bodies = source if isinstance(source, list) else [source]
    words = _spoken_words(text)
    if words and len(bodies) == len(shots):
        # 不让「旧稿可有无标签旁白」把明确无人声的画面说明读出来。只核对当前镜头。
        muted = [str(i) for i, (body, (_, shot)) in enumerate(zip(bodies, shots), 1)
                 if no_voice_requested(body) and _spoken_words(shot) and not fragment_speech_lines(body, names=names)]
        if muted:
            return f"镜头 {'、'.join(muted)} 已标明无人声。删除这些镜头的 <d> 人声，保留画面动作和环境声。"
    if not lines:
        # 旧稿可能只有无标签的旁白原文。画面栏、道具文字与音效不提供朗读依据。
        if not words or not any(body.strip() for body in bodies):
            return ""
        original = _turn_key("".join(row for body in bodies for row in body.splitlines()
                                     if not nonverbal_only(row)))
        if any(_turn_key(word) not in original for word in words):
            return "分镜卡没有这些台词，删除自行添加的 <d> 人声，保留原有动作和环境声。"
        return ""
    groups = [fragment_speech_lines(body, names=names) for body in bodies]
    script = [line for group in groups for line in group]
    if [line.text for line in script] != lines:
        return ""
    if not _align_turns(script, words):
        return ("台词顺序或发声人分段与分镜不符。按原顺序逐句写 <d>，"
                "换人、心声转对白、广播转对白都要另起一句，不要增写台词。")
    if not isinstance(source, list) or len(shots) != len(groups) or not all(body.strip() for body in bodies):
        return ""
    by_shot = [_spoken_words(body) for _, body in shots]
    if sum(map(len, by_shot)) != len(words):
        return "台词写在了镜头之外。把每句 <d> 移回分镜卡对应的 [Shot N]，总述和声场段不重复台词。"
    wrong = [str(i) for i, (group, spoken) in enumerate(zip(groups, by_shot), 1)
             if (group or spoken) and not _align_turns(group, spoken)]
    if wrong:
        return f"镜头 {'、'.join(wrong)} 的台词和分镜卡对不上。把每句 <d> 放回原镜头，保留发声人和切点。"
    return ""


def repair_issues(text: str, *, lines: list[str] | None = None, card_shots: int = 0, duration: float = 0.0,
                  pictured=(), characters=(), source: str | list[str] = "",
                  shot_durations: list[float] | None = None) -> list[tuple[str, str]]:
    """写稿后的「必须修」清单：[(类别, 发回给写稿模型的一句话)]。空列表 = 不用返修。

    类别：structure 格式缺段 / shots 镜头数、顺序或切点错误 / duration 时长对不上 / dialogue 台词没写全 /
    picture 写了 <Picture N> / cast 人数锁矛盾 / costume 有定妆图的角色写了衣物 / text 画面里写了原文没有的字 /
    fake_speech 没台词的镜头张嘴。只认平台头部格式（官方 H3）的稿。
    烧字幕不在这里查（12-09 用户定：是 U24 工作流的问题，暂时不靠改稿处理）。"""
    value = text or ""
    if not value.strip():
        return [("structure", "英文稿是空的，按输出格式重新写完整结果")]
    if not is_header_format(value):
        return [("structure", "没有按输出格式写：先写平台头部 Scene / Characters / Objects / Style / Duration / H3 Mode / "
                              "Scene Layout，再写 integrated_multimodal_description 和逐镜 [Shot N]（第 1 条）")]
    issues: list[tuple[str, str]] = []
    if "Closed Cast Lock" not in value:
        issues.append(("structure", "Scene Layout 缺少 Closed Cast Lock 人数锁（第 6 条）"))
    shots = _shots(value)
    head = _DURATION_LINE.search(value)
    if not shots:
        issues.append(("structure", "缺少逐镜的 [Shot N] 段落（第 1 条）"))
    elif card_shots and len(shots) != card_shots:
        issues.append(("shots", f"分镜卡有 {card_shots} 个镜头，英文稿写了 {len(shots)} 个 [Shot N]：按分镜卡一镜写一个 [Shot N]，"
                                f"顺序和切点不变，不合并、不拆分、不新增（第 13 条）"))
    elif any(name != f"Shot {i}" for i, (name, _) in enumerate(shots, 1)):
        issues.append(("shots", "镜头编号有跳号、重复或错序。按分镜卡顺序从 [Shot 1] 开始连续编号。"))
    elif empty := [name for name, body in shots if not body.partition("]")[2].strip()]:
        issues.append(("shots", "以下镜头只有编号，按对应分镜卡补齐画面和动作：" + "、".join(empty)))
    elif reason := _shot_cut_issue(shots, float(duration or (head[1] if head else 0)), shot_durations or []):
        issues.append(("shots", reason))
    if duration:
        if not head:
            issues.append(("duration", f"缺少有效的片段时长，请在头部写 Duration: {float(duration):g} seconds。"))
        elif abs(float(head.group(1)) - float(duration)) > 0.5:
            issues.append(("duration", f"Duration 写成了 {float(head.group(1)):g} 秒，本片段是 {float(duration):g} 秒（第 4 条）"))
    missing = missing_dialogue(value, lines or [])
    if missing:
        issues.append(("dialogue", "以下台词没有逐字出现在 <d> 里，请按原文语言选用对应标签并补齐（第 4 条）：" + "；".join(missing)))
    elif lines is not None and source:
        if reason := _turn_issue(value, shots, lines, source, set(characters)):
            issues.append(("turns", reason))
    if re.search(r"<(?:Picture|Subject|Audio) \d+>", value):
        issues.append(("picture", "正文写了 <Picture N> / <Subject N> / <Audio N>：写稿时只用 @名称，编号由系统提交时换（第 2 条）"))
    for hint in cast_hints(value, shots):
        issues.append(("cast", hint + "（第 6 条：Characters、Closed Cast Lock 和每镜人数名单要一致）"))
    worn = _costume_mentions(value, pictured, characters)
    if worn:
        where = "；".join(f"{name}：{'、'.join(words[:4])}" for name, words in worn.items())
        issues.append(("costume", f"有定妆图的角色写了具体衣物（{where}）：服装以定妆图为准，删掉这些衣物名称、颜色和款式，"
                                  f"只保留第一次出场那一句服装锁（第 5、12 条）"))
    stray = _unsourced_text(value, "\n".join(source) if isinstance(source, list) else source)
    if stray:
        where = "；".join(f"{name}「{snippet}」" for name, snippet in stray[:5])
        issues.append(("text", f"画面里写了原文没有的文字（{where}）：可写字的表面原文没给字就写 blank / unlettered，"
                               f"不把名字、地名或台词写成画面上的字（第 21 条）"))
    fake = [name for name, body in shots if "<d>" not in body and _FAKE_SPEECH.search(body)]
    if fake:
        issues.append(("fake_speech", "这些没台词的镜头写了张嘴 / 欲言又止 / 默念，会被当成说话、配出人声：" + "、".join(fake)
                       + "。改成闭着嘴的表情和动作（第 18 条）"))
    return issues


# 返修时发回写稿模型的说明：只改清单里的地方，其余（镜头、台词、@名称、头部字段）原样保留
REPAIR_PREFIX = ("上面的英文稿有以下必须修正的问题。只改这些地方，其余内容、镜头数和顺序、原文台词、@名称、平台头部字段都保持不变，"
                 "然后重新输出完整结果（从 Scene 一直到 non_diegetic_music）：")


def repair_request(issues: list[tuple[str, str]]) -> str:
    return REPAIR_PREFIX + "\n" + "\n".join(f"{i}. {msg}" for i, (_kind, msg) in enumerate(issues, 1))


def repair_score(issues: list[tuple[str, str]]) -> int:
    """比较原稿和返修稿用：格式缺段 / 台词没写全 / 镜头数不对最伤出片，各算 3 分，其余 1 分。"""
    heavy = {"structure", "dialogue", "turns", "shots"}
    return sum(3 if kind in heavy else 1 for kind, _msg in issues or [])


# ===================== 12-09：分镜卡精简 =====================
# 拆镜写好的 frame_prompt / video_prompt 是长字段串（场次、空间、轴线、机位侧别、同场光线、镜头覆盖、主体、切镜理由、
# 开场状态、动作链、结束状态、表演落点、声音承接、环境与动作声），一镜 1500–2000 字。以前卡片每项只截前 360 字，
# 写稿模型只看得到「场次 / 空间 / 轴线」这些每镜都一样的场面交代，真正要演的动作链（→）、运镜和结束状态全被截掉；
# 人物状态里还带着「造型：靛蓝粗棉交领短褐、炭灰布裤…」，有定妆图的角色也照文字写衣服（本机 8 段旧稿全中）。
# 这里按字段重排：动作和运镜放最前，去掉每镜重复的场面交代、内部字段（机位侧别、场次号）、有定妆图角色的造型、
# 道具的尺度外观归属（Objects 头部已有），中间镜头不重复开场 / 结束状态。没有这些字段的老格式原样返回 None。
_CARD_KEYS = ("场次", "空间", "轴线", "机位侧别", "同场光线", "镜头覆盖", "主体", "切镜理由", "开场状态", "结束状态",
              "表演落点", "声音承接", "环境与动作声")
_CARD_KEY_AT = re.compile("(" + "|".join(_CARD_KEYS) + ")：")
_CARD_BLOCK = re.compile(r"\s*[；;，,]?\s*((?:道具)?[\u4e00-\u9fffA-Za-z0-9·]{1,16})（")
_CARD_FIELD = re.compile(r"[，,](?=(?:空间位置|身体朝向|注视对象|左手持物|右手持物|造型|伤势|情绪|形态与数量|尺度|外观|归属|物理位置)：)")
_CARD_SCENE_NO = re.compile(r"^场次\s*S?\d+\s*$")
_CARD_INTERNAL = re.compile(r"场次\s*S?\d+[。；;]?|机位侧别：\s*[A-Za-z0-9]+[。；;]?")


def _card_close(text: str, start: int) -> int | None:
    depth = 0
    for k in range(start, len(text)):
        if text[k] in "（(":
            depth += 1
        elif text[k] in "）)":
            depth -= 1
            if depth == 0:
                return k
    return None


def _card_fields(text: str) -> list[tuple[str | None, str]]:
    """按「字段名：」切（括号里不切）；字段名前面的内容 key=None。"""
    out: list[tuple[str | None, str]] = []
    depth, key, start, i = 0, None, 0, 0
    while i < len(text):
        ch = text[i]
        if ch in "（(":
            depth += 1
        elif ch in "）)":
            depth = max(0, depth - 1)
        if depth == 0 and (i == 0 or text[i - 1] in "。；;"):
            m = _CARD_KEY_AT.match(text, i)
            if m:
                out.append((key, text[start:i]))
                key, start, i = m.group(1), m.end(), m.end()
                continue
        i += 1
    out.append((key, text[start:]))
    return [(k, v.strip().strip("。；; ")) for k, v in out if v.strip().strip("。；; ")]


def _card_state(value: str, pictured: set[str]) -> tuple[str, str]:
    """「林川（…）；苏晚（…）；道具伞（…）」→ 精简后的状态串 + 状态后面接着写的动作 / 运镜正文。"""
    blocks, pos = [], 0
    while True:
        m = _CARD_BLOCK.match(value, pos)
        if not m:
            break
        end = _card_close(value, m.end() - 1)
        if end is None:  # 拆镜字段本身被截断了：残块不要
            return "；".join(blocks), ""
        name = m.group(1)
        keep = []
        for field in _CARD_FIELD.split(value[m.end():end]):
            key = field.split("：", 1)[0]
            if key == "造型" and name in pictured:
                continue  # 服装以定妆图为准（第 5 条）
            if key == "伤势" and "无可见伤势" in field:
                continue
            if name.startswith("道具") and key in ("尺度", "外观", "归属"):
                continue  # Objects 头部和物品信息里已有
            keep.append(field.strip().rstrip("。，,"))
        blocks.append(f"{name}（{'，'.join(x for x in keep if x)}）")
        pos = end + 1
    return "；".join(blocks), value[pos:].strip().strip("。；; ")


def compact_card_field(text: str, *, kind: str, first: bool = True, last: bool = True, pictured=()) -> str | None:
    """kind="frame"（第 1 镜开场构图）或 "video"（每镜动作）。返回精简后的文字；不是字段串格式时返回 None（调用方用原文）。"""
    items = _card_fields(text or "")
    if not any(key for key, _v in items):
        return None
    names = {str(x) for x in (pictured or []) if x}
    buckets: dict[str | None, list[str]] = {}
    for key, value in items:
        if key in ("开场状态", "结束状态"):
            state, rest = _card_state(value, names)
            if state:
                buckets.setdefault(key, []).append(state)
            if rest:
                buckets.setdefault(None, []).append(rest)
        else:
            buckets.setdefault(key, []).append(value)
    # 场次号、机位侧别是拆镜内部的编号，夹在正文里的也去掉
    buckets[None] = [s for s in (_CARD_INTERNAL.sub("", v).strip("。；; ") for v in buckets.get(None, []))
                     if s and not _CARD_SCENE_NO.match(s)]
    if kind == "frame":
        order = [(None, ""), ("镜头覆盖", "镜头"), ("主体", "主体"), ("开场状态", "开场状态")]
    else:
        order = [(None, ""), ("切镜理由", "切镜理由"), ("镜头覆盖", "镜头"), ("主体", "主体"), ("表演落点", "表演落点")]
        if last:
            order.append(("结束状态", "结束状态"))
        order.append(("声音承接", "声音"))
        if first:
            order.append(("同场光线", "光线"))
    parts = [f"{label}：{v}" if label else v for key, label in order for v in buckets.get(key, [])]
    return re.sub(r"。{2,}", "。", "。".join(parts)) or None


CARD_COMPACT_LIMIT = 800
