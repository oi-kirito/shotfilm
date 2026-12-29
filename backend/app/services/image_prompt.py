"""资产出图的三套固定模板（角色 / 场景 / 道具），服务端拼装。

对齐参考站 aimetis（抓包见 `docs/参考站-aimetis-全量抓取.md` §3）：
请求体里只发资产的**纯描述**（我们的 `ProjectAsset.description`），
模板由服务端拼装，拼装结果存回 `asset.prompt`。

为什么要把模板放服务端而不是让模型自己写：模板里真正值钱的是**构图 + 打光 + 约束**
三段固定要求 —— 纯白背景、三视图同高同基线、不裁切鞋履、不生成文字水印。
这些是「资产设定板」这种图能用的硬条件，让模型每次自己发挥必然飘。

**与参考站的一处差异**：参考站的【风格】段由它自己的风格库现拼（抓包里同一个风格在
角色 / 场景 / 道具下的措辞都不重样，带明显的模型改写痕迹）；我们这边用本地的
`STYLE_PRESETS` 正向词，再按类别裁掉不成立的那几类短语（见 `_adapt_style`），
模板只补**与风格无关**的打光要求（设定板要均匀中性棚拍光，这条对任何风格都成立）。
"""

from __future__ import annotations

from collections.abc import Iterable
import re

from app.services.style_presets import (
    MEDIUM_2D,
    MEDIUM_2D_PAINT,
    MEDIUM_3D,
    MEDIUM_3D_REAL,
    MEDIUM_LIVE,
    MEDIUM_PHYSICAL,
    asset_kind_style,
    guess_medium,
    style_medium_kind,
)

# 资产设定板的统一画幅 —— 参考站三套模板都用 16:9，成品 2048×1152。
ASSET_IMAGE_RATIO = "16:9"

# 场景里的结构件：即使被单独提成了道具，也属于空间本身，场景图里照画（见 build_asset_image_prompt）。
_SCENE_FIXTURE = re.compile(
    r"(门|窗|帘|墙|柱|梯|桌|椅|凳|台|柜|架|床|榻|灶|炉|沙发|吧台|招牌|货架|栏杆|水槽)$"
)

# 只移除句首画幅标记。标记后同一句的服装、空间、材质仍是出图依据。
_FRAMING_PREFIX = re.compile(
    r"(?:^|(?<=[。；;\n]))\s*\d{1,2}\s*[:：比]\s*\d{1,2}\s*[横竖]?屏?"
    r"(?:构图|画幅|画面)\s*[，,：:。；;]?"
)

# 三视图：左侧 30% 头部特写 + 右侧 70% 三个全身（正 / 严格 90° 左视 / 后视）。
_CHARACTER = {
    "lead": "【主体】",
    "detail": "【外观】",
    "blocks": [
        (
            "【角色还原】",
            "必须保持描述中的年龄、脸型、体型、肤质与生活状态，各视图为同一个角色；"
            "儿童保持儿童比例，成年与老年按各自描述表现，不擅自增龄、减龄或美化。"
            "病弱、瘦削、疲惫不等于苍老，不额外添加描述未要求的年龄特征。"
            "头部特写完整展示发型与领口，面容清晰可辨；皮肤与细节的表现方式服从项目画风。",
        ),
        (
            "【角色一致性】",
            "整张图只有一个角色设计：左侧头像与右侧三个视图是同一个人的四个观察角度，不是四个人，"
            "不是人物阵容、不同造型方案或男女对照。"
            "全部视图的性别、年龄、脸型、肤色、体型、发型、发色、眼镜、服装、配饰和鞋履完全一致；"
            "没有描述的配饰不新增，已有配饰不摘掉，仅改变观察角度。",
        ),
        (
            "【构图】",
            "16:9，纯白、干净、无纹理、无渐变、无地面、无反光带背景的角色设定板："
            "画面左侧约 30% 为正面头部特写，必须完整展示发型与领口；"
            "画面右侧约 70% 水平并排三个全身，从左到右为正视、严格 90° 左侧视、后视；"
            "正视面对镜头，侧视只显示一侧轮廓且不转头看镜头，后视背对镜头且不露脸；"
            "不得用三个正面人物替代。头像区与全身区之间保留清晰的竖向纯白间隔，不加分隔线；"
            "三个全身视图必须包含完整鞋履与脚部，不得裁切；三视图同高、同尺度、同基线；"
            "采用相同的正交投影与缩放比例，头顶、肩线、腰线、膝线及鞋底分别对齐；"
            "禁止近大远小、透视缩短或逐个缩小，头像特写不参与全身高度对齐；"
            "中性站姿、自然放松表情；均匀中性白棚拍光，四面受光一致，无投影色、无轮廓光、无逆光；"
            "禁止仰拍、宽银幕叙事构图、手持、运镜和环境透视。",
        ),
        ("【风格】", "{style}；均匀中性棚拍光，无环境光。"),
        (
            "【约束】",
            "纯白背景，无任何场景元素，无地面反光，无霓虹/街道/建筑，无环境光、无轮廓光、"
            "无逆光、无色光，无其他人物，无互动动作，无字幕/水印/UI/画面文字；"
            "头部特写不得裁切发型与领口；全身视图不得裁切鞋履与脚部；"
            "避免{negative}。",
        ),
    ],
}

# 道具：单件、略俯视三分之二侧视角，把结构 / 材质 / 功能标记看清楚。
_PROP = {
    "lead": "【主体】",
    "detail": "【结构与材质】",
    "blocks": [
        (
            "【展示构图】",
            "纯白、干净、无纹理、无渐变背景，只展示单一完整道具，采用略俯视的三分之二侧主视角，"
            "完整呈现整体轮廓、部件连接、材质与功能标记，边缘清晰可见；"
            "优先让主要识别面与描述中明确的操作部位可见；提到后盖或背面细节不等于只拍背面，"
            "除非明确要求背视，否则不能只展示背面而藏起主要操作面。部件比例服从已给定的相对尺度；"
            "均匀中性白棚拍光，四面受光一致，无投影色、无轮廓光、无逆光、无环境光，"
            "过强景深或反光不得挡住结构。",
        ),
        ("【风格】", "{style}；均匀中性棚拍光，无环境光。"),
        (
            "【约束】",
            "纯白背景，画面里只有这件道具本身，不得出现人物、人脸、手部或人体特写，无手持、无场景、"
            "无使用动作、无多件同类道具，无环境光、无轮廓光、"
            "无逆光、无色光，无字幕/水印/UI/画面文字；"
            "避免{negative}。",
        ),
    ],
}

# 场景：单张干净环境图、稳定单一主机位（不做多角度拼贴）。
_SCENE = {
    "lead": "【空间主体】",
    "detail": "【空间结构】",
    "blocks": [
        (
            "【空镜铁律】",
            "这是无人空镜的环境参考图：画面中不得出现任何人（人物 / 人影 / 剪影 / 人群 / 肢体 / 手部），"
            "也不要有正在发生的动作或剧情事件；描述里出现「推车 / 行人 / 穿梭 / 忙碌」这类动态词时，"
            "一律理解为静止陈设（空置的车、停放的物），不要把它们画成人。",
        ),
        (
            "【光照与构图】",
            "单张干净的环境参考图，稳定单一主机位，广角镜头（等效 24-35mm）拍这个空间的完整形态："
            "地面、墙面、顶面（或天空）要同时交代清楚，能看清前中后景与空间延展方向；"
            "陈设只作中景 / 前景点缀：任何一个物件都不得占满画面、或单独成景（禁止特写 / 局部 / 微距）；"
            "平视或略高机位，横构图，非纯白背景，不做多角度拼贴；"
            "时间与光源严格服从描述：夜景就是夜景、雨天就是雨天，保留描述里写明的冷暖光源、"
            "灯具位置与主色调，不要改成白天或晴天；在此前提下曝光充足，暗部仍能看清空间结构，"
            "不加描述没有的彩色光与舞台光。",
        ),
        ("【风格】", "{style}"),
        (
            "【约束】",
            "再强调一次：无人物、无人影、无剪影、无人群、无肢体、无手部、无动作、无剧情事件；"
            "无对白字幕、水印、UI 与画面文字；"
            "避免改变门窗位置或另造建筑；"
            "避免{negative}。",
        ),
    ],
}

# kind → 模板。`asset.kind` 的取值见 models/project.py 的 ASSET_KINDS。
# 场景描述里提到人的从句要**整段删掉**：只写「不得出现人物」不够 —— 模型会照着描述
# 画人。实测描述「周围聚集着静止的人群剪影」→ 出图里就是一排人影（用户报「不对还是有人」）。
_SCENE_PEOPLE_WORDS = (
    "人物", "人群", "人流", "人潮", "人影", "人形", "路人", "行人", "观众", "群众",
    "角色", "主角", "主人公", "士兵", "骑士", "侍卫", "守卫", "商贩", "摊贩",
    "男子", "女子", "老人", "少年", "少女", "孩童", "孩子", "婴儿", "队伍",
    # 身份 / 职业 / 亲属词：描述里写了「秃顶老板站在门口」「医生在查房」也会把人画出来
    "老板", "店主", "店员", "医生", "护士", "大夫", "警察", "司机", "士兵", "军人",
    "老兵", "外卖员", "快递员", "乘客", "顾客", "同事", "学生", "老师", "少女",
    "少年", "女孩", "男孩", "老太太", "老头", "大爷", "大妈", "阿姨", "叔叔",
    "母亲", "父亲", "妈妈", "爸爸", "儿子", "女儿", "妻子", "丈夫", "他们", "她们",
)
# 按标点切从句、**连标点一起带上**：保留的从句原样拼回去 —— 把「。」也改成「，」会
# 抹掉「主体句 / 结构句」的分界（_split_lead 靠句子分界拆两段）。
_SCENE_CLAUSE_RE = re.compile(r"[^，。；、,;]+[，。；、,;]?")


def strip_scene_people(text: str, names: Iterable[str] = ()) -> str:
    """把场景描述里提到人的从句去掉（场景出图必须是空镜）。

    两类都要挡：写人的**通用词**（人群 / 路人 / 老板…），和**角色名**
    （实测「陈磊和李雪在楼顶训练」「陈小满昏迷在病床上」—— 光靠通用词挡不住，
    出图里就是那几个角色站在场景里）。

    整个描述都在写人时保留原文 —— 宁可能删不干净，也别把描述摘成空串。
    """
    src = text or ""
    hits = tuple(_SCENE_PEOPLE_WORDS) + tuple(n for n in names if n)
    clauses = _SCENE_CLAUSE_RE.findall(src)
    kept = [c for c in clauses if not any(w in c for w in hits)]
    if not kept:
        return src
    out = "".join(kept).strip()
    while out and out[-1] in "，、,;":
        out = out[:-1]
    return out


def _strip_scene_props(text: str, reserved: list[str]) -> str:
    """保留道具之前的空间描述，连同道具一起去掉同句后续的细节（如「天线弯折」）。"""
    kept = []
    for sentence in re.split(r"[。；;\n]", text):
        clauses = []
        for clause in _SCENE_CLAUSE_RE.findall(sentence):
            if any(name in clause for name in reserved):
                break
            clauses.append(clause)
        part = "".join(clauses).strip().rstrip("，,、")
        if part:
            kept.append(part)
    return "。".join(kept)


TEMPLATES = {"character": _CHARACTER, "scene": _SCENE, "prop": _PROP}

# 项目风格没配负向词时的兜底清单（沿用模板里原来那套，别让约束段一条负向都没有）。
DEFAULT_NEGATIVE = {
    "character": "卡通，动漫，三维渲染感，塑料皮肤，过度磨皮，过度锐化，低质量，模糊，畸形手部，多余手指",
    "scene": "卡通，动漫，三维渲染感，塑料质感，过度磨皮，过度锐化，低质量，模糊，标志，文字，字幕",
    "prop": (
        "卡通，动漫，三维渲染感，塑料质感，过度磨皮，过度锐化，低质量，模糊，水印，标志，"
        "文字，字幕，畸形手部，多余手指"
    ),
}

# 【风格】段的「按类裁剪」：参考站对同一份风格正向词，会按资产类别只保留对该类成立的短语
# （实测对照见 docs/参考站-aimetis-全量抓取.md）。角色 / 道具是纯白背景的设定板，背景、构图、
# 光线、氛围、场景类描述于它无意义甚至打架；场景是环境图，人体、人物设计、情绪表演类描述不适用。
# 这是对参考站行为的确定性近似：它那三段风格词里有明显的模型改写痕迹（同一风格的措辞在三类
# 资产下都不重样），没法用查表复刻，这里只保证不再把错类别的描述塞进去。
_STYLE_DROP = {
    "character": (
        "背景", "构图", "取景", "布景", "姿势", "光影", "光线", "氛围",
        "场景", "画面", "环境", "运镜", "透视", "景别", "灯光",
        "道具",  # 打磨12：「精心排列的道具」「手工制作的道具」在角色设定板里会招来手持物
    ),
    "scene": (
        "人体", "皮肤", "人物", "角色", "五官", "眼睛", "表情", "姿势",
        "情绪", "表演", "服饰", "衣着",
        # 打磨12：场景参考图是静止空镜，「手持摄影的动感」「电影化运动模糊」会让参考图本身糊掉、歪掉（港片风格）
        "运动模糊", "手持",
    ),
    "prop": (
        "背景", "构图", "取景", "布景", "姿势", "光影", "光线", "氛围",
        "场景", "画面", "环境", "运镜", "透视", "景别", "灯光",
        "人体", "皮肤", "人物", "角色", "五官", "眼睛", "表情", "情绪", "表演", "服饰", "衣着",
        # 「富有表现力的棱角脸部设计」「戏剧化轮廓光」这类词在道具上会把模型拉去画人像，
        # 也和道具模板的「无人物、无轮廓光」直接打架，一并裁掉。
        "脸部", "面部", "脸型", "妆容", "头发", "发型", "轮廓光",
    ),
}

# 一句话的结尾标点 —— 用它把描述切成「一句主体 + 其余细节」。
_SENTENCE_END = "。！？!?"


def _split_lead(text: str) -> tuple[str, str]:
    """把描述切成 (第一句, 其余)。切不出来就整段当第一句。

    参考站的 `editor_text` 就是**一整段**描述，服务端按句切成【主体】+【外观/结构】；
    照做，资产详情里用户随便写一段也能拼出对的形状。
    """
    text = " ".join(text.split())
    for i, ch in enumerate(text):
        if ch in _SENTENCE_END:
            return text[: i + 1], text[i + 1 :].strip()
    return text, ""


def _split_clauses(text: str) -> list[str]:
    """按中英文的逗号 / 分号切开一串短语，去掉空白。"""
    return [p.strip() for p in re.split(r"[，,；;]", text or "") if p.strip()]


# 打磨11：开头那句写媒介的短语不裁。实测「风格化三维画面」「二维黑白水墨画面」「三维微缩模型画面」因为带「画面」
# 在角色设定板里被整句裁掉，角色图的【风格】段一个媒介词都不剩、也不加风格锁（16 个 3D 预设、4 个 2D 预设）。
_MEDIUM_CLAUSE_WORDS = (
    "三维", "二维", "3D", "2D", "定格", "黏土", "粘土", "实体模型", "微缩模型", "潮玩", "水墨", "插画",
    "动画", "动漫", "日漫", "赛璐璐", "漫画", "真人", "实拍",
    # 打磨12：「港片电影氛围」带「氛围」，角色 / 道具图原来整句裁掉，风格段一个媒介词都不剩
    "港片",
)
# 媒介短语里也带这些词时照样裁（场景图不能写人、道具图不能写脸）
_STYLE_HARD_DROP = {
    "character": (),
    "scene": ("人体", "皮肤", "人物", "角色", "五官", "眼睛", "表情", "服饰", "衣着"),
    "prop": ("人体", "皮肤", "人物", "角色", "五官", "眼睛", "表情", "服饰", "衣着", "脸部", "面部", "发型", "头发"),
}


# 打磨12：角色 / 道具是纯白背景 + 均匀中性棚拍光的设定板，风格里写「戏剧化逆光、霓虹招牌、湿润路面、浅景深、
# 35 毫米镜头」这类打光 / 环境 / 镜头短语，和同一段末尾的「均匀中性棚拍光」、约束段的「无轮廓光、无逆光、无霓虹/街道」
# 直接打架（实测港片角色图【风格】整段都是街景和逆光）。这些短语在设定板里裁掉；但短语里带配色或材质的保留
# （「沉稳的墨绿、灰褐与自然暖光」「柔和棚光、真实接触阴影和哑光粘土表面」），色调和材质是同项目各素材对齐的关键。
_SHEET_SOFT_DROP = (
    "逆光", "轮廓光", "侧光", "追光", "窗光", "钨丝灯", "路灯", "霓虹", "布光", "日光", "硬光", "投射", "棚光", "辉光",
    "街道", "路面", "柏油路", "招牌", "夜色", "遗迹", "山峦", "迷雾", "雾气", "薄雾", "巷道", "山水",
    "前后景", "前景", "远景", "景深", "散景", "虚化", "运动模糊", "手持", "摄影机", "框景", "镜头",
)
_SHEET_KEEP_COLOR = re.compile(r"[红橙黄绿青蓝紫褐棕赭]|金色|暗金|沙金|香槟金|米白|灰白|灰阶|配色|色彩|色调")
_SHEET_KEEP_MATERIAL = (
    "表面", "质感", "材质", "纹理", "树脂", "黏土", "粘土", "木", "纸", "布料", "织物", "金属", "皮革", "丝", "玻璃",
)


def _sheet_soft_drop(p: str) -> bool:
    """设定板（角色 / 道具）里要裁的打光、环境、镜头短语；带配色或材质的不裁。"""
    if not any(w in p for w in _SHEET_SOFT_DROP):
        return False
    return not (_SHEET_KEEP_COLOR.search(p) or any(w in p for w in _SHEET_KEEP_MATERIAL))


def _adapt_style(style: str, kind: str) -> str:
    """按资产类别裁掉风格里不适用的短语；裁没了就原样返回（宁可不裁也不能空）。"""
    drop = _STYLE_DROP.get(kind) or _STYLE_DROP["prop"]
    hard = _STYLE_HARD_DROP.get(kind, _STYLE_HARD_DROP["prop"])
    sheet = kind != "scene"

    def keep(i: int, p: str) -> bool:
        if i == 0 and any(w in p for w in _MEDIUM_CLAUSE_WORDS) and not any(w in p for w in hard):
            return True  # 开头的媒介句（「港片电影氛围」「黏土定格动画微缩风格」）任何类别都不裁
        if sheet and _sheet_soft_drop(p):
            return False
        if not any(w in p for w in drop):
            return True
        # 只保第一句：媒介几乎都写在开头（「风格化三维画面」「真人自然环境电影摄影」）；后面带媒介词的
        # 「电影化动漫背景」「高级封面插画构图」照样裁，免得把背景、构图带进设定板
        return i == 0 and any(w in p for w in _MEDIUM_CLAUSE_WORDS) and not any(w in p for w in hard)

    kept = [p for i, p in enumerate(_split_clauses(style)) if keep(i, p)]
    return "，".join(kept) if kept else (style or "").strip()


# 场景是空镜：不管项目负向词怎么配，这几个词都必须出现在负面清单里。
_SCENE_NEGATIVE_EXTRA = (
    "人物，人脸，人影，剪影，人群，肢体，手部，走动的人，"
    # 场景参考图要的是「整个空间」：特写会把某个物件放大成主体，视频模型照着锁场景就错了
    "特写，局部，微距，狭窄取景，单件物品特写"
)


_NEGATIVE_CLASH = {
    "character": ("棚拍", "平淡光线"),
    "prop": ("棚拍", "平淡光线"),
    "scene": ("空旷",),
}


def _negative_list(negative: str, kind: str, style: str = "", medium: str = "") -> str:
    """约束段末尾的负向清单：项目风格的负向词优先，没配就退回兜底那套。"""
    custom = (negative or "").strip()
    text = custom or DEFAULT_NEGATIVE.get(kind, DEFAULT_NEGATIVE["prop"])
    illustrated = medium in (MEDIUM_2D, MEDIUM_2D_PAINT, MEDIUM_3D) or any(
        word in style for word in ("动漫", "日漫", "国漫", "动画", "赛璐璐", "卡通", "三维", "3D", "3d", "厚涂")
    )
    if not custom and illustrated:
        # 只调整默认清单；用户明确配置的负向词不擅自覆盖。
        text = "，".join(
            word for word in text.split("，") if word not in ("卡通", "动漫", "三维渲染感")
        )
    if not custom and medium in (MEDIUM_PHYSICAL, MEDIUM_3D_REAL):
        # 打磨11：自定义的定格 / 写实三维风格没配负向词时，兜底清单里补上「不要真人照片」，去掉和媒介打架的词
        clash = ("卡通", "动漫", "三维渲染感", "塑料皮肤", "塑料质感")
        text = "，".join(["真人照片", "真人演员", *(w for w in text.split("，") if w and w not in clash)])
    if custom:
        # 打磨12：预设负向词里和出图模板本身打架的几条去掉 —— 港片「无菌感棚拍光线」、黑色电影「平淡光线」撞上设定板的
        # 「均匀中性棚拍光」；港片「空旷街道」撞上场景图的「无人空镜」。只影响素材出图，视频提示词不经过这里。
        clash = _NEGATIVE_CLASH.get(kind, ())
        text = "，".join(w for w in re.split(r"[，,]", text) if w.strip() and not any(c in w for c in clash))
    text = text.strip("。；;、， ")
    if kind == "scene":
        text = f"{text}，{_SCENE_NEGATIVE_EXTRA}" if text else _SCENE_NEGATIVE_EXTRA
    return text


CHARACTER_LIVE_LOCK = "最终画面必须是真人演员影棚定妆照质感：干净纯色背景、均匀柔和的影棚布光、中性表情，不要剧情场景，不要卡通或二维动画。"


# 打磨11：风格锁按媒介给句子。live / 2d / 3d 三句和原来一字不差（老项目已出的图、已有测试都按这几句）。
_LOCKS = {
    MEDIUM_LIVE: "最终画面必须保持真人电影剧照质感，不要卡通或二维动画。",
    MEDIUM_2D: "最终画面必须是二维动画剧照，明确不是真人实拍照片、不是实景摄影。",
    MEDIUM_2D_PAINT: "最终画面必须是二维绘画插画（手绘笔触、线条或墨色），明确不是真人实拍照片、不是实景摄影、不是三维渲染。",
    MEDIUM_3D: "最终画面必须是三维动画剧照，明确不是真人实拍照片、不是实景摄影，不使用真人演员与真实摄影质感。",
    MEDIUM_3D_REAL: (
        "最终画面必须是写实风格的三维动画剧照（写实三维 CG 渲染：真实比例与物理材质），明确是三维渲染，"
        "不是真人实拍照片、不是实景摄影，不使用真人演员与真实摄影质感。"
    ),
}
# 实体模型（定格 / 黏土 / 微缩 / 潮玩）：角色句沿用 11-25 晚那句；场景、道具原来也套「人物是手工人偶」，
# 场景空镜里提人物反而招人，且没说布景本身是微缩模型（实测候车亭出成插画三维），单独写。
PHYSICAL_LOCKS = {
    "character": (
        "最终画面必须是手工实体模型的三维动画剧照：人物是手工制作的人偶（黏土、树脂或布料等实体材质），"
        "五官与比例带人偶的概括感，明确不是真人实拍照片、不是真人演员，不使用真实人类皮肤与真实摄影质感。"
    ),
    "scene": (
        "最终画面必须是手工实体模型的三维动画剧照：整个空间是手工制作的微缩实景布景（木、纸、布、树脂、黏土等实体材质），"
        "尺度统一，门、凳、台阶、窗台等尺寸与同项目道具保持同一微缩比例，"
        "边缘与表面带轻微手工痕迹，明确不是真实街景或室内的实拍照片，不使用真实摄影质感。"
    ),
    "prop": (
        "最终画面必须是手工实体模型的三维动画剧照：道具是按统一小比例手工制作的实体模型（木、纸、布、树脂、黏土等材质），"
        "与同项目的微缩布景同一比例，表面带轻微手工痕迹，明确不是真实物品的产品照片。"
    ),
}
# 实体模型类的角色：锁句只说「人偶」时，脸仍会出成写实（实测老人全身手办感、脸偏写实），补一段专门管脸。
PUPPET_FACE_NOTE = (
    "人物是实体人偶，不是真人：脸是雕塑出来的黏土、树脂或硅胶表面，五官概括、轮廓圆润，眼睛是珠状或绘制的人偶眼；"
    "皮肤是哑光手作表面，无毛孔、无汗毛、无照片级皱纹与斑点；年龄只靠雕刻出的大块皱纹、发型、体态和服装表现，"
    "老人同样是概括的人偶脸，不做写实老人肖像；头发是毛毡、纤维或雕塑发块；服装是小尺寸真实布料，可见布纹与针脚。"
    # 打磨12：描述里「皱纹很深、皮肤黝黑粗糙、老年斑」这类写实细节会把脸往写实老人照片拉（实测 fa6b 老人脸偏写实）
    "描述里写到的深皱纹、粗糙或黝黑的皮肤、斑点、胡茬、眼袋等细节，一律用雕刻出的概括纹路和手绘上色表现，不做照片级皮肤；"
    "人偶与同项目的微缩布景、道具按同一比例制作，做工和材质语言一致。"
)
# 打磨12：实体模型类角色图额外的负向词（不管项目负向词怎么配都带上），专门压写实人脸
PUPPET_NEGATIVE_EXTRA = "写实人脸，真人皮肤质感，皮肤毛孔，照片级皱纹，写实老人肖像"
PUPPET_SUBJECT_PREFIX = "一个实体人偶角色（不是真人）："


def _medium_of(style: str, style_text: str = "") -> str:
    """预设按 key 定死；自定义风格先按完整风格猜，猜不出再看按类裁剪后的短句。"""
    return style_medium_kind("", style) or guess_medium(style_text)


def _lock_for(medium: str, kind: str = "character") -> str:
    if medium == MEDIUM_PHYSICAL:
        return PHYSICAL_LOCKS.get(kind, PHYSICAL_LOCKS["prop"])
    return _LOCKS.get(medium, "")


def _style_lock(style: str, kind: str = "character") -> str:
    """把风格类型拉到提示词最前面，避免场景描述盖过风格权重。

    11-24 SHUO 导入风格：2D 厚涂插画写「二维…厚涂」，不能当三维；11-25 晚：定格 / 黏土 / 微缩 / 潮玩原来不含
    「三维」不锁，GPT 出图直接出成真人照片。打磨11：媒介统一由 style_presets.style_medium_kind 判（预设按 key，
    自定义按关键词、先去掉「不要三维」这类否定说法）。
    """
    text = (style or "").strip()
    if not text:
        return ""
    return _lock_for(_medium_of(text), kind)


def build_asset_image_prompt(
    kind: str,
    text: str,
    *,
    name: str = "",
    style: str = "",
    negative: str = "",
    people_names: Iterable[str] = (),
    prop_names: Iterable[str] = (),
    style_reference: bool = False,
    prompt_profile: str = "",
) -> str:
    """把资产的纯描述拼成完整出图提示词。

    形状（以角色为例）：

        【主体】第一句
        【外观】其余描述          ← 只有描述不止一句时才出这一段
        【构图】…（固定）
        【风格】项目风格；均匀中性棚拍光，无环境光。
        【约束】…（固定）

    【风格】段按资产类别裁剪，【约束】段末尾接项目风格的负向词（上游没有独立 negative 字段）。
    描述为空时返回空串 —— 调用方自己决定退回什么（见 comic.asset_image_params）。
    `negative` 是项目风格的负向提示词，没传就用 `DEFAULT_NEGATIVE` 兜底。
    `name` 目前只在道具上用：补进【主体】当物件名，避免描述里没写物件类型时模型乱画。
    """
    tpl = TEMPLATES.get(kind) or _PROP
    text = (text or "").strip()
    if kind == "character":
        # 资产描述末尾常拼着「；性格：…」：性格画不出来，混进出图提示词只会让模型自由发挥
        text = re.split(r"[；;]\s*性格[:：]", text)[0].strip().rstrip("。；; ")
    # 描述里自带的「9:16竖构图」这类画幅说明会和模板固定的 16:9 设定板打架（实测场景描述
    # 开头写着竖构图、出来的却是横图），画幅由模板统一决定，这里去掉
    text = _FRAMING_PREFIX.sub("", text).strip()
    if not text:
        return ""
    reserved_note = ""
    if kind == "scene":
        # 场景必须空镜：描述里提到人的从句直接删掉 —— 只加负面词不够，模型会照着
        # 描述把人画出来（实测「周围聚集着静止的人群剪影」→ 图里就是一排人影）。
        text = strip_scene_people(text, people_names)
        # 只给能拿起来的小物件留位。门窗、桌椅、灶台、柜台这类是空间本身的结构件，
        # 删掉它们所在的整句会把场景特征一起删光（实测「雨夜面馆」只剩一间普通厨房）。
        reserved = [
            name for name in prop_names
            if name and name in text and not _SCENE_FIXTURE.search(name)
        ]
        if reserved:
            text = _strip_scene_props(text, reserved) or name.strip() or "道具所在的空置空间"
            reserved_note = "【独立道具留位】不画" + "、".join(reserved) + "，保留其摆放空间；道具将在后续按独立设定图加入。"
    _bookish = any(word in name for word in ("日记", "笔记", "账本", "本子", "册", "卷轴", "牌匾", "匾额", "书信", "古籍")) or (
        "书" in name and not any(word in name for word in ("书架", "书桌", "书柜", "书店", "书房", "书包")))
    if kind == "prop" and (_bookish or any(word in name + text for word in ("信封", "请柬", "信纸", "纸条", "邀请函"))):
        text = re.sub(r"(?:写着|写有|印着|印有|题字|落款|字体|字样)[^。；;\n]*", "", text).strip()
        text += "。纸面与封面保持空白，不生成汉字、字母、数字、印章文字或仿文字笔画；保留纸张颜色、折痕、封口与边角磨损。"
    if prompt_profile == "muse":
        return _muse_asset_prompt(
            kind, text, name=name, style=style, negative=negative, reserved_note=reserved_note,
            style_reference=style_reference,
        )
    lead, rest = _split_lead(text)
    # SHUO 导入的风格给场景 / 道具各写了一句专用短句，有就用它，没有才按类裁剪（11-24）
    kind_style = asset_kind_style(style, kind)
    style_text = kind_style or _adapt_style(style, kind) or "电影级照片写实感"
    # 短句里常没有「实拍 / 三维」这类类型词，锁定句退回按完整风格判断
    # 打磨11：原来角色只按裁剪后的短句判，媒介句被裁掉就不锁（16 个 3D 预设的角色图无锁）；现在都按完整风格判
    medium = _medium_of(style, style_text)
    puppet = kind == "character" and medium == MEDIUM_PHYSICAL
    # 道具的描述往往写的是「谁在用 / 干什么用」，物件类型只在 name 上（例：「手机」的
    # 描述全文没有一个「手机」），主体段不补名字就没有可画的物件，模型会自己编（实测编成了
    # 人物头像）。角色 / 场景的描述本身就写明主体，不加名字，免得名字漏进画面变成文字。
    subject = f"{name.strip()}：{lead}" if kind == "prop" and name.strip() else lead
    if puppet:
        # 打磨12：主体句开头就点明「人偶」—— 只写「七十岁老人」时出图模型先按真人老人去画，后面的锁句压不回来
        subject = f"{PUPPET_SUBJECT_PREFIX}{subject}"
    lines = [f"{tpl['lead']}{subject}"]
    if rest:
        lines.append(f"{tpl['detail']}{rest}")
    if reserved_note:
        lines.append(reserved_note)
    style_lock = _lock_for(medium, kind)
    # 11-25 P9：写实角色出的是定妆设定板，「电影剧照」会把模型往有场景、有情绪的画面带
    if kind == "character" and medium == MEDIUM_LIVE:
        style_lock = CHARACTER_LIVE_LOCK
    if style_lock:
        lines.append(f"【风格锁定】{style_lock}")
    if puppet:
        lines.append(f"【人偶质感】{PUPPET_FACE_NOTE}")
    if style_reference:
        lines.append(
            "【画风锚点】随附第 1 张参考图只用于对齐画风、笔触、材质与光影语言；"
            "其中的任何人物、服装、道具、构图和背景都不得照搬。"
        )
    negative_text = _negative_list(negative, kind, style_text, medium)
    if puppet:
        negative_text = _with_puppet_negative(negative_text)
    for head, body in tpl["blocks"]:
        if not negative_text:
            body = body.replace("避免{negative}。", "")
        if puppet and head == "【角色还原】":
            # 「必须保持描述中的…肤质」对人偶是往写实皮肤拉，换成人偶自己的面部材质
            body = body.replace("肤质", "人偶面部材质")
        lines.append(head + body.format(style=style_text, negative=negative_text))
    return "\n".join(lines)


def _with_puppet_negative(text: str) -> str:
    """负向清单末尾补上压写实人脸的词（已有的不重复）。"""
    have = set(re.split(r"[，,]", text or ""))
    extra = [w for w in PUPPET_NEGATIVE_EXTRA.split("，") if w not in have]
    return "，".join([p for p in ((text or "").strip("。；;、，, "), *extra) if p])


def _muse_asset_prompt(
    kind: str, text: str, *, name: str, style: str, negative: str,
    style_reference: bool, reserved_note: str = "",
) -> str:
    """Keep the existing sheet layout so downstream portrait crops stay valid."""
    subject = f"{name}：{text}" if kind == "prop" and name else text
    lines = [f"【主体】{subject}"]
    if reserved_note:
        lines.append(reserved_note)
    if kind == "character":
        lines.append(
            "【构图】16:9角色设定板。左侧约30%为正面头部特写，完整显示发型与领口；"
            "右侧约70%为同一个角色的正面、严格90°侧面、背面三个全身视图。"
            "头像区与全身区之间保留清晰的竖向纯白间隔，不加分隔线。"
            "三个全身视图使用相同的正交投影与缩放比例，水平并排、等宽排列；"
            "头顶位于同一水平线，鞋底位于同一水平线，肩线、腰线和膝线分别对齐。"
            "禁止近大远小、透视缩短或逐个缩小；头像特写不参与全身高度对齐。"
            "头顶到鞋底完整入画，四周留白，自然直立，双臂放松，不弯腰屈膝。"
            "各视图保持相同年龄、脸型、体型、发型、服装及配饰；仅改变观察角度。"
            "按主体描述表现儿童、成年或老年特征，不额外改变年龄与生活状态。"
            "纯白背景，均匀柔和的中性棚拍光。"
        )
    elif kind == "scene":
        lines.append(
            "【构图】16:9单张无人环境参考图，平视广角，"
            "交代前中后景、空间通道、门窗位置与固定陈设。"
            "保留描述中已有的时间、天气、光源及材质，不新增人物或剧情动作。"
            "完整空间取景，不做局部特写或多角度拼贴。"
        )
    else:
        lines.append(
            "【构图】16:9单件道具设定图，三分之二侧视角，整体完整入画。"
            "清楚呈现形状、连接结构、颜色、材质与已有磨损。"
            "优先展示主要识别面和描述中明确的操作部位；除非明确要求背视，不得只展示背面。"
            "纯白背景，柔和中性棚拍光；仅展示道具本身，不画持物的人或手。"
        )
    muse_style = asset_kind_style(style, kind) or _adapt_style(style, kind) or "电影级照片写实感"
    lines.append(f"【画风】{muse_style}。")
    # 打磨11：muse 出图原来没有风格锁，定格 / 写实三维这类最容易被出成真人照片
    medium = _medium_of(style, muse_style)
    muse_lock = CHARACTER_LIVE_LOCK if (kind == "character" and medium == MEDIUM_LIVE) else _lock_for(medium, kind)
    if muse_lock:
        lines.append(f"【风格锁定】{muse_lock}")
    muse_puppet = kind == "character" and medium == MEDIUM_PHYSICAL
    if muse_puppet:
        lines[0] = f"【主体】{PUPPET_SUBJECT_PREFIX}{subject}"
        lines.append(f"【人偶质感】{PUPPET_FACE_NOTE}")
    if style_reference:
        lines.append(
            "【参考图】第1张只控制画风与材质，不复制其中的人物、服装、道具或背景；"
            "后续参考图控制当前主体的身份与外观，构图按上述要求。"
        )
    else:
        lines.append(
            "【参考图】如有随附图片，只用于保持当前主体的身份与外观，构图按上述要求。"
        )
    lines.append("【画面】仅生成图片，不添加说明文字、标签、水印或界面。")
    muse_negative = _negative_list(negative, kind, muse_style, medium)
    if muse_puppet:
        muse_negative = _with_puppet_negative(muse_negative)
    if muse_negative:
        lines.append(f"【排除】{muse_negative}。")
    return "\n".join(lines)

# 设定板里「正面头部特写」那一格（相对整张图的比例：左、宽、上、高）。
# 给图模型当参考图时只喂这一格 —— 整张板有四个视角，模型会「照着板画」：
# 把侧视 / 后视也当成画面里的人，一个角色出两个（见 storage.crop_character_bust）。
CHARACTER_SHEET_BUST = (0.0, 0.295, 0.035, 0.70)
