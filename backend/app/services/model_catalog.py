"""模型目录：种子数据、按场景下发、model_str 解析。

对齐参考实现 `GET /models/available?scene=xxx` 的返回形态：
    {"tier_names": {...}, "models": [{name, provider, provider_key, model_name,
      model_str, is_default, capabilities, access}, ...]}

`access` 里带会员等级门控 —— 前端据此给模型打「VIP / SVIP」锁。
"""

import json
import logging
import re
from pathlib import Path

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ModelEntry, ModelProvider, User
from app.models.model_route import AppSetting
from app.models.user import PLAN_LABELS
from app.services import linked_models, providers
from app.config import get_settings, resolve_codex_binary

logger = logging.getLogger(__name__)

# 等级 → 前端展示名（对齐参考实现的 tier_names）
TIER_NAMES = {"basic": "VIP", "standard": "SVIP", "premium": "SSVIP"}


def _caps(input_formats: list[str], output_formats: list[str], alias: str, display: str) -> dict:
    return {
        "model_alias": alias,
        "display_name": display,
        "input_formats": input_formats,
        "output_formats": output_formats,
        "input_protocols": ["chat_completions"],
        "structured_output_methods": ["json_mode", "json_schema"],
    }


def _video_caps(
    input_formats: list[str],
    output_formats: list[str],
    alias: str,
    display: str,
    *,
    prompt_profile: str,
) -> dict:
    caps = _caps(input_formats, output_formats, alias, display)
    caps["prompt_profile"] = prompt_profile
    return caps


def _seedream_caps(alias: str, display: str, *, max_pixels: int) -> dict:
    """Seedream 图像条目：按官方「图片生成 API」size 参数写上总像素范围（11-25 打磨 5 核实）。

    https://www.volcengine.com/docs/82379/1541523 ：Seedream 4.0 为 [1280x720, 4096x4096]，
    Seedream 5.0 pro / flash 为 [1280x720, 2048x2048x1.1025=4624220]。档位旁标像素
    （image_size_preview）和真正出图（ark/image.py）都按它夹。注意：老库的条目是首次初始化时种的，
    不会自动补这两个字段 —— 那时按模型 id 认代际兜底（services/ark_image_size.py），数值相同。

    打磨 6：档位只给这一代装得下的（5.0 没有 4K，见 specs.size）；设置里还能给条目选「Seedream 版本」
    （capabilities.seedream_generation），选了就以它为准。种子条目不写这个字段（= 自动识别，按模型 id 认）。
    """
    caps = _caps(["text", "image"], ["image"], alias, display)
    caps["min_image_pixels"] = 1280 * 720
    caps["max_image_pixels"] = max_pixels
    return caps


def _access(required_tier: str | None = None, locked: list[str] | None = None) -> dict:
    return {
        "allowed": True,
        "allowed_specs": [""],
        "locked_specs": locked or [],
        "required_tier": required_tier,
        "required_tier_by_spec": {},
    }


# 默认种子：一个方舟渠道 + 各场景模型
DEFAULT_PROVIDER = {
    "key": "ark",
    "name": "火山方舟",
    "base_url": "https://ark.cn-beijing.volces.com/api/v3",
    "protocol": "ark",
    # 配了 Key 就走真实上游，不跟随 .env 的 ARK_MOCK 演示开关。
    "mock_mode": "off",
}

ACE_MUSIC_PROVIDER = {
    "key": "acemusic",
    "name": "ACE Music",
    "base_url": "https://api.acemusic.ai",
    "protocol": "openai",
    "mock_mode": "off",
    "sort_order": 20,
}

ACE_MUSIC_MODEL = {
    "provider_key": "acemusic",
    "scene": "audio_generation",
    "display_name": "ACE-Step 1.5 Turbo",
    "upstream_model": "acemusic/acestep-v1.5-turbo",
    "is_default": False,
    "sort_order": 30,
    "capabilities": {
        **_caps(["text"], ["audio"], "ace-step-1-5-turbo", "ACE-Step 1.5 Turbo"),
        "audio_protocol": "acemusic",
    },
    "access": _access(),
    "specs": {
        "duration": {"min": 5, "max": 240, "default": 30},
        "instrumental": {"default": False},
        "language": ["zh", "en", "ja"],
        "format": ["mp3"],
    },
    "price_multiplier": 0.0,
}

# 「已初始化」标记：模型目录只在一台机器第一次启动时种一次默认模型。
# 之后用户怎么配（删掉、停用、清空）都不再补 —— 见 seed_defaults。
SEED_MARKER_KEY = "model_catalog_seeded"

# 音色库。
# `key` 必须与 `app/services/ark/mock.py` 的 `_VOICE_HZ` 对齐 —— mock 模式按 key 取基频，
# 真上游（豆包语音合成）也认这些 key，所以联调和线上是同一套标识。
# `sample` 是试听用的短句：前端「试听」按钮直接拿它去合成，不用真台词。
# `tags` 决定音色选择器里的分类页签（一个音色可以同时属于多类，
# 例如低沉男声既在「男性角色」也在「反派与冲突」）；
# `emoji` / `accent` 是卡片头像：我们没有真人肖像素材，用渐变底 + 字形代替，
# 不引外部图片，也就不存在盗用别人素材的问题。
VOICE_LIBRARY: list[dict] = [
    {
        "key": "female_bright",
        "name": "清亮女声",
        "gender": "female",
        "desc": "年轻明亮，适合少女、活泼角色",
        "sample": "这是清亮女声的试听，适合少女和活泼的角色。",
        # 试听音频：声音走本地，不调上游合成（文件在 frontend/public/voice_samples）
        "sample_url": "/voice_samples/female_bright.mp3",
        "duration_sec": 6.62,
        "tags": ["女性角色"],
        "emoji": "🎀",
        "accent": "#f06292",
    },
    {
        "key": "female_warm",
        "name": "温柔女声",
        "gender": "female",
        "desc": "柔和亲切，适合女主、旁白",
        "sample": "这是温柔女声的试听，适合女主角和旁白叙述。",
        "sample_url": "/voice_samples/female_warm.mp3",
        "duration_sec": 8.79,
        "tags": ["女性角色", "旁白解说"],
        "emoji": "🌸",
        "accent": "#ba68c8",
    },
    {
        "key": "female_mature",
        "name": "成熟女声",
        "gender": "female",
        "desc": "沉稳有质感，适合御姐、长辈",
        "sample": "这是成熟女声的试听，适合御姐和长辈角色。",
        "sample_url": "/voice_samples/female_mature.mp3",
        "duration_sec": 5.39,
        "tags": ["女性角色"],
        "emoji": "🌷",
        "accent": "#8e7cc3",
    },
    {
        "key": "male_young",
        "name": "青年男声",
        "gender": "male",
        "desc": "清爽干净，适合少年、男主",
        "sample": "这是青年男声的试听，适合少年和男主角。",
        "sample_url": "/voice_samples/male_young.mp3",
        "duration_sec": 4.73,
        "tags": ["男性角色"],
        "emoji": "🍃",
        "accent": "#4db6ac",
    },
    {
        "key": "male_steady",
        "name": "沉稳男声",
        "gender": "male",
        "desc": "平稳克制，适合正剧角色",
        "sample": "这是沉稳男声的试听，适合正剧里的角色。",
        "sample_url": "/voice_samples/male_steady.mp3",
        "duration_sec": 7.46,
        "tags": ["男性角色"],
        "emoji": "🪵",
        "accent": "#5c7cfa",
    },
    {
        "key": "male_deep",
        "name": "低沉男声",
        "gender": "male",
        "desc": "厚重低沉，适合反派、霸总",
        "sample": "这是低沉男声的试听，适合反派和强势的角色。",
        "sample_url": "/voice_samples/male_deep.mp3",
        "duration_sec": 2.88,
        "tags": ["男性角色"],
        "emoji": "🗡️",
        "accent": "#546e7a",
    },
    {
        "key": "child",
        "name": "童声",
        "gender": "neutral",
        "desc": "轻快稚气，适合儿童角色",
        "sample": "这是童声的试听，适合小孩子说话。",
        "sample_url": "/voice_samples/child.mp3",
        "duration_sec": 4.30,
        "tags": ["儿童少年"],
        "emoji": "🧸",
        "accent": "#ffb74d",
    },
    {
        "key": "narrator",
        "name": "旁白",
        "gender": "neutral",
        "desc": "中性平叙，适合画外音、解说",
        "sample": "这是旁白的试听，适合画外音和剧情解说。",
        "sample_url": "/voice_samples/narrator.mp3",
        "duration_sec": 7.62,
        "tags": ["旁白解说"],
        "emoji": "🎙️",
        "accent": "#78909c",
    },
]

# 页签顺序固定（前端「全部」由自己补在最前），从 tags 里出现过的词去重得来。
VOICE_GROUPS: list[str] = [
    "女性角色",
    "男性角色",
    "儿童少年",
    "老年",
    "情绪演绎",
    "角色扮演",
    "方言",
    "旁白解说",
    "英语外语",
]

# 音色包的目录名记录的是素材来源，不是声音特征。这里只按文件名补内容标签，
# 让一个「温柔御妈」同时出现在女性、角色扮演里，而不是埋在 700 多条的大杂烩。
VOICE_FEMALE_HINTS = (
    "女声", "女性", "女人", "女孩", "少女", "姑娘", "御姐", "萝莉", "太太",
    "妈妈", "母亲", "姐姐", "妹妹", "婆婆", "奶奶", "阿姨", "婶婶", "姑姑",
    "嫂子", "皇后", "太后", "妃子", "公主", "夫人", "她", "长发", "马尾",
    "秀发", "裙", "高跟鞋", "妆容", "丰满", "婀娜", "美艳", "妩媚",
)
VOICE_MALE_HINTS = (
    "男声", "男性", "男人", "男孩", "少年", "先生", "少爷", "公子", "青年",
    "爸爸", "父亲", "哥哥", "弟弟", "叔叔", "伯伯", "舅舅", "爷爷", "汉子",
    "小伙", "大叔", "老者", "老汉", "他", "黝黑", "憨厚", "憨直", "魁梧",
    "壮实", "胡须", "胡子", "胡茬", "粗犷", "板寸", "平头", "硬朗", "律师",
)
VOICE_CHILD_HINTS = (
    "儿童", "孩童", "小孩", "幼子", "稚童", "正太", "萝莉", "宝宝", "婴儿",
    "十二三岁", "十一二岁",
)
VOICE_CHILD_AGE_HINTS = (
    "儿童", "孩童", "小孩", "幼子", "稚童", "正太", "萝莉", "十一二岁", "十二三岁",
)
_VOICE_CHILD_AGE_RE = re.compile(
    # 「十X岁」「X十X岁」这类两位数年龄仍要排除（十八岁/三十二岁/二十七八岁都不是儿童）；
    # 但「七八岁」「六七岁」这种连续两个单字数的口语说法（没有「十」）要认成儿童年龄。
    r"(?<![一二三四五六七八九十])十[一二三]?岁"
    r"|(?<!十)(?<!十[一二三四五六七八九])[六七八九]岁"
)
VOICE_ELDER_HINTS = (
    "老年", "老人", "老奶", "奶奶", "大爷", "老爷", "老太", "婆婆", "高僧",
    "花白", "白发", "六十", "七十", "八十", "九旬",
)
VOICE_EMOTION_HINTS = (
    "哭", "笑", "愤怒", "生气", "悲伤", "难过", "害怕", "惊恐", "尖叫",
    "激动", "冷笑", "阴狠", "虚弱", "疯", "癫", "温柔", "冷酷",
)
VOICE_DIALECT_HINTS = (
    "方言", "东北", "四川", "重庆", "广东", "粤语", "河南", "河北", "天津",
    "山东", "陕西", "湖南", "湖北", "江浙", "上海", "台湾", "港台",
)
VOICE_NARRATOR_HINTS = (
    "旁白", "解说", "播讲", "讲述", "有声", "朗读", "播音", "纪录片",
)


def _voice_pack_tags(voice: dict) -> list[str]:
    name = str(voice.get("name") or "")
    source = {str(tag) for tag in (voice.get("tags") or []) if tag}
    tags = set(source)

    female_name = any(word in name for word in VOICE_FEMALE_HINTS)
    male_name = any(word in name for word in VOICE_MALE_HINTS)
    if female_name != male_name:
        tags.add("女性角色" if female_name else "男性角色")
    elif voice.get("gender") in {"female", "male"}:
        tags.add("女性角色" if voice["gender"] == "female" else "男性角色")

    if any(word in name for word in VOICE_CHILD_HINTS):
        tags.add("儿童少年")
    if any(word in name for word in VOICE_ELDER_HINTS):
        tags.add("老年")
    if any(word in name for word in VOICE_EMOTION_HINTS):
        tags.add("情绪演绎")
    if any(word in name for word in VOICE_DIALECT_HINTS):
        tags.add("方言")
    if any(word in name for word in VOICE_NARRATOR_HINTS):
        tags.add("旁白解说")
    if any("a" <= ch.lower() <= "z" for ch in name):
        tags.add("英语外语")

    if not tags:
        tags.add("角色扮演")
    return [group for group in VOICE_GROUPS if group in tags] + sorted(
        tags.difference(VOICE_GROUPS)
    )


# 素材包导入的本地音色（`scripts/import_voice_samples.py` 生成）。
# 没跑过导入脚本时这个文件不存在 —— 那就只有内置那几条，功能照常。
_PACK_MANIFEST = Path(__file__).resolve().parents[1] / "data" / "voice_pack.json"


def _load_voice_pack() -> tuple[list[dict], list[str]]:
    try:
        raw = json.loads(_PACK_MANIFEST.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.info("没有音色包清单（先跑 scripts/import_voice_samples.py 才会多出一批音色）")
        return [], []
    voices = [
        {**v, "tags": _voice_pack_tags(v)}
        for v in (raw.get("voices") or [])
        if isinstance(v, dict) and v.get("key") and v.get("name")
    ]
    groups = [g for g in (raw.get("groups") or []) if isinstance(g, str)]
    return voices, groups


_PACK_VOICES, _PACK_GROUPS = _load_voice_pack()
VOICE_LIBRARY = [*VOICE_LIBRARY, *_PACK_VOICES]

# 动态参考音色：合成时直接带 WAV 与逐字原文，不依赖上传后的语音 URI。
_VOICE_REFERENCE_MANIFEST = (
    Path(__file__).resolve().parents[1] / "data" / "voice_references.json"
)


def _load_voice_references() -> tuple[list[dict], dict[str, dict]]:
    try:
        raw = json.loads(_VOICE_REFERENCE_MANIFEST.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return [], {}
    library: list[dict] = []
    refs: dict[str, dict] = {}
    data_dir = _VOICE_REFERENCE_MANIFEST.parent
    for item in raw.get("voices") or []:
        if not isinstance(item, dict) or not item.get("key") or not item.get("name"):
            continue
        sample = data_dir / str(item.get("sample") or "")
        text = str(item.get("text") or "").strip()
        if not sample.is_file() or not text:
            logger.warning("动态参考音色 %s 缺样音或原文，已跳过", item["key"])
            continue
        library.append({k: v for k, v in item.items() if k not in ("sample", "text")})
        refs[item["key"]] = {"sample": sample, "text": text}
    return library, refs


_REFERENCE_VOICES, VOICE_REFERENCES = _load_voice_references()
VOICE_LIBRARY = [*VOICE_LIBRARY, *_REFERENCE_VOICES]
VOICE_GROUPS = [*VOICE_GROUPS, *(g for g in _PACK_GROUPS if g not in VOICE_GROUPS)]

VOICE_KEYS = [v["key"] for v in VOICE_LIBRARY]
VOICE_NAME_BY_KEY = {v["key"]: v["name"] for v in VOICE_LIBRARY}
DEFAULT_VOICE_KEY = "female_warm"

# 「AI 推荐」的线索表：(线索词, 音色 key, 权重, 这条线索的说法)。
# 故意写成明规则而不是丢给大模型 —— 推荐必须能说清「凭什么是它」，
# 用户才敢点「清除」把绑定退掉再重推一次。理由会随结果一起回给前端。
VOICE_HINT_RULES: list[tuple[tuple[str, ...], str, int, str]] = [
    (("少女", "活泼", "明亮", "元气", "萝莉", "小丫头"), "female_bright", 3, "台词偏年轻活泼"),
    (("温柔", "亲切", "柔和", "甜美", "姑娘", "轻声"), "female_warm", 3, "台词偏温柔亲切"),
    (("御姐", "成熟", "冷艳", "气场", "威严", "长辈", "夫人", "女王", "本座", "妇人", "刻薄", "遗孀"), "female_mature", 3, "台词偏成熟有气场"),
    (("少年", "青年", "清爽", "公子", "师兄", "小生", "小伙"), "male_young", 3, "台词偏青年男性"),
    (("沉稳", "稳重", "正剧", "师长", "将军", "老夫", "沧桑", "儒雅", "年长", "上了年纪", "克制", "沉默寡言", "官袍", "审官"), "male_steady", 3, "台词偏沉稳克制"),
    (("反派", "低沉", "霸总", "魔王", "冷笑", "找死", "区区", "阴狠", "伪善"), "male_deep", 3, "台词偏低沉强势"),
    (("小孩", "儿童", "稚气", "宝宝", "男孩", "女孩", "幼子", "娘亲", "哥哥抱"), "child", 3, "台词偏儿童"),
    (("旁白", "解说", "画外音", "讲述", "很久以前", "话说"), "narrator", 3, "像是旁白或解说"),
]

# 连性别都判不出来时给中性音色 —— 随手安一个女声，男角色就会被配成女声。
NEUTRAL_VOICE_KEY = "narrator"

# 上游各家语音合成的音色命名不一样，界面上一律用我们自己的 key（female_warm / narrator…），
# 发请求前再按模型映射成上游 id。硅基流动的 CosyVoice2 只认
# `FunAudioLLM/CosyVoice2-0.5B:alex` 这种写法，直接传 `narrator` 会被 400 Invalid voice 拒掉。
SILICONFLOW_TTS_PREFIX = "FunAudioLLM/CosyVoice2-0.5B"
SILICONFLOW_VOICE_BY_KEY = {
    "female_bright": "anna",
    "female_warm": "bella",
    "female_mature": "diana",
    "male_young": "benjamin",
    "male_steady": "charles",
    "male_deep": "david",
    "child": "claire",
    "narrator": "alex",
}


# 硅基的声音复刻映射：pack 音色 key → speech:xxx（scripts/register_voice_clones.py 生成）。
# 复刻音色合成时要的是 uri 本身，不再拼 `模型:音色名` 前缀。
_CLONE_MANIFEST = Path(__file__).resolve().parents[1] / "data" / "voice_clones.json"


def _load_voice_clones() -> dict[str, str]:
    try:
        raw = json.loads(_CLONE_MANIFEST.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.info("没有复刻音色映射（先跑 scripts/register_voice_clones.py 才会有）")
        return {}
    return {k: v for k, v in (raw.get("clones") or {}).items() if isinstance(v, str)}


VOICE_CLONES = _load_voice_clones()


def upstream_voice(model: str, voice_key: str | None) -> str:
    """界面选中的音色 key → 上游认的音色 id；认不出来必须报错。

    硅基那条：复刻过的 pack 音色（VOICE_CLONES）直接用复刻 uri 合成；内置 8 个按
    名字映射；两者都不是时显式失败 —— 静默换声线会把男角色配成女声。
    `Invalid voice` 把整段配音带崩（实测：面馆老板配的是 pack_0194，一句都合不出来）。
    """
    key = (voice_key or "").strip()
    if not key:
        return key
    if SILICONFLOW_TTS_PREFIX in (model or ""):
        # 复刻过的音色优先：这是用户真正选中的那个声音，不是预置替代品
        clone = VOICE_CLONES.get(key)
        if clone:
            return clone
        name = SILICONFLOW_VOICE_BY_KEY.get(key)
        if name is None:
            raise ValueError(f"未知音色：{key}")
        return f"{SILICONFLOW_TTS_PREFIX}:{name}"
    return key


# 人设小传里的亲属 / 身份词最能说明性别：「苏念养父」比「面容沧桑」可信得多。
# 按**出现位置**取最靠前的那个 —— 周先生小传里「亲生父亲」在前、「寻找女儿」在后，算男性。
VOICE_GENDER_MARKERS: list[tuple[str, tuple[str, ...]]] = [
    (
        "male",
        tuple(dict.fromkeys(
            VOICE_MALE_HINTS
            + ("养父", "父亲", "亲父", "爹", "爸爸", "爷爷", "祖父", "外公", "养弟", "弟弟",
               "儿子", "兄", "兄长", "大哥", "少爷", "男子", "男人", "老汉", "老头", "大爷",
               "叔叔", "伯父", "丈夫", "二老爷", "老爷", "胡须", "胡子", "胡茬", "长须",
               "短须", "须发", "蓄须", "喉结", "老板", "店主", "师傅")
        )),
    ),
    (
        "female",
        tuple(dict.fromkeys(
            VOICE_FEMALE_HINTS
            + ("养母", "母亲", "亲母", "生母", "娘", "妈妈", "奶奶", "祖母", "外婆", "养女",
               "女儿", "嫡女", "女子", "女人", "姐姐", "妹妹", "妻子", "之妻", "夫人", "遗孀",
               "妇人", "妇女", "少妇", "嫂", "老板娘", "大妈", "阿姨", "大姐", "姑娘")
        )),
    ),
]

# 音色属于哪个性别：语气命中的音色跟判定的性别相反时，以性别为准（男角色别配女声）。
VOICE_GENDER_BY_KEY = {
    "female_bright": "female",
    "female_warm": "female",
    "female_mature": "female",
    "male_young": "male",
    "male_steady": "male",
    "male_deep": "male",
}


def _gender_from_markers(text: str) -> str | None:
    """亲属 / 职业词判性别：取出现位置最靠前的；同位置优先**长词**。

    同位置优先长词是为了「老板娘」——不然它会被「老板」先判成男性。
    """
    explicit = re.search(r"(?:^|[\s，,；;：:])(?:性别\s*[:：]?\s*)?([男女])(?=$|[\s，,；;。/]|\d)", text)
    if explicit:
        return "female" if explicit[1] == "女" else "male"
    # 「其他」「吉他」里的“他”不是人称代词。
    probe = text.replace("其他", "其〇").replace("吉他", "吉〇")
    found: tuple[int, int, int, str] | None = None
    for order, (gender, words) in enumerate(VOICE_GENDER_MARKERS):
        for w in words:
            pos = probe.find(w)
            rank = (pos, -len(w), order)
            if pos >= 0 and (found is None or rank < found[:3]):
                found = (*rank, gender)
    return found[3] if found else None


def _gender_from_profile(
    *, name: str, role: str, description: str, bio: str, text: str
) -> tuple[str | None, str]:
    """按可信度判性别：角色名 > 定位 > 外观 > 小传 > 台词。"""
    if name.endswith(("母", "娘", "姐", "妹", "婆", "嫂", "婶", "姨")):
        return "female", "按角色名判断性别"
    if name.endswith(("父", "爹", "爷", "哥", "弟", "叔", "伯", "舅")):
        return "male", "按角色名判断性别"
    for value, reason in (
        (name, "按角色名判断性别"),
        (role, "按角色定位判断性别"),
        (description, "按人设外观判断性别"),
        (bio, "按人物小传判断性别"),
        (text, "按配音文案判断性别"),
    ):
        gender = _gender_from_markers(value)
        if gender:
            return gender, reason
    return None, ""


def _voice_age_group(blob: str) -> str | None:
    if any(word in blob for word in VOICE_CHILD_AGE_HINTS) or _VOICE_CHILD_AGE_RE.search(
        blob
    ):
        return "child"
    if any(
        word in blob
        for word in (*VOICE_ELDER_HINTS, "五十", "中年", "皱纹深", "年过半百")
    ):
        return "elder"
    return None


def voice_info(key: str | None) -> dict:
    """按 key 取音色；未知 key 必须报错，禁止静默换声线。"""
    for v in VOICE_LIBRARY:
        if v["key"] == key:
            return v
    raise ValueError(f"未知音色：{key}")


def recommend_voice(
    text: str = "",
    name: str = "",
    description: str = "",
    bio: str = "",
    role: str = "",
    stage_description: str = "",
) -> dict:
    """按「配音文案 + 资产名/描述 + 人物小传」推荐音色，并说明理由。

    返回 voice_key / name / desc / reason / alternatives，前端直接显示，
    不用自己再猜哪条规则命中了。
    `bio` 是剧本分析产出的人物小传：外貌描述经常一个性别词都没有（苏建军、
    苏阳、周梅都这样），以前直接掉中性「旁白」；小传里有「养父 / 亲生母亲 /
    之妻」这类亲属词，判性别准得多。
    """
    blob = " ".join(
        x.strip() for x in (stage_description, text, name, description, bio, role) if x and x.strip()
    )
    scores: dict[str, int] = {}
    why: dict[str, list[str]] = {}
    for words, key, weight, label in VOICE_HINT_RULES:
        hit = [w for w in words if w in blob]
        if hit:
            scores[key] = scores.get(key, 0) + weight * len(hit)
            why.setdefault(key, []).append(f"{label}（{'/'.join(hit[:2])}）")

    gender, gender_reason = _gender_from_profile(
        name=name,
        role=role,
        description=description,
        bio=bio,
        text=text,
    )
    age_context = stage_description.strip() or blob
    age_group = _voice_age_group(age_context)
    if stage_description and any(word in stage_description for word in ("幼年", "童年", "儿时")):
        age_group = "child"
    ranked = sorted(scores, key=lambda k: (-scores[k], VOICE_KEYS.index(k)))

    key = ""
    if age_group == "child":
        key = "child"
    elif gender == "male":
        male_ranked = [
            candidate
            for candidate in ranked
            if VOICE_GENDER_BY_KEY.get(candidate) == "male"
        ]
        key = male_ranked[0] if male_ranked else ""
        if age_group == "elder" and key != "male_deep":
            key = "male_steady"
        key = key or ("male_steady" if age_group == "elder" else "male_young")
    elif gender == "female":
        female_ranked = [
            candidate
            for candidate in ranked
            if VOICE_GENDER_BY_KEY.get(candidate) == "female"
        ]
        key = female_ranked[0] if female_ranked else ""
        mature = age_group == "elder" or any(
            word in age_context for word in ("三十", "四十", "五十", "母亲", "夫人", "妇人")
        )
        if mature:
            key = "female_mature"
        key = key or "female_warm"
    elif ranked and ranked[0] == "narrator":
        key = "narrator"
    else:
        key = NEUTRAL_VOICE_KEY

    if key == "child" and age_group == "child":
        reason = "按人设年龄判断为儿童角色"
    elif scores.get(key):
        # 同分时按音色库顺序取靠前的，保证同一段文案每次推同一个结果
        reason = "；".join(why.get(key, [])) or "按文案语气匹配"
    elif gender:
        reason = gender_reason or "按人设描述判断性别"
    else:
        reason = "描述里没有性别线索，先给中性音色，可手动更换"

    info = voice_info(key)
    return {
        "voice_key": key,
        "name": info["name"],
        "desc": info.get("desc", ""),
        "reason": reason,
        "score": scores.get(key, 0),
        "alternatives": [
            {"key": k, "name": voice_info(k)["name"]}
            for k in ranked
            if k != key
            and (
                gender is None
                or VOICE_GENDER_BY_KEY.get(k, "neutral") in (gender, "neutral")
            )
        ][:3],
    }

DEFAULT_MODELS: list[dict] = [
    # ---- 文本 ----
    # 这几条按「本账号真能调通」挑的：方舟控制台上没开通的模型，
    # /models 列表里看得见，真发 /chat/completions 会 404 InvalidEndpointOrModel.NotFound。
    # `replaces` 是老库的迁移钩子：把旧的同位置模型改指向新 id（见 seed_defaults）。
    {
        "scene": "text_generation",
        "display_name": "Doubao Seed 2.1 Pro",
        "upstream_model": "doubao-seed-2-1-pro-260915",
        "is_default": True,
        "sort_order": 10,
        "replaces": "doubao-seed-1-6-250615",
        "capabilities": _caps(["text", "image"], ["text"], "doubao-seed-2-1-pro", "Doubao Seed 2.1 Pro"),
        "access": _access(),
        "specs": {"temperature": {"min": 0, "max": 2, "default": 0.7}},
        "price_multiplier": 1.0,
    },
    {
        "scene": "text_generation",
        "display_name": "DeepSeek V4.1 Flash",
        "upstream_model": "deepseek-v4-1-flash-260910",
        "is_default": False,
        "sort_order": 20,
        "replaces": "deepseek-v3-250324",
        "capabilities": _caps(["text"], ["text"], "deepseek-v4-1-flash", "DeepSeek V4.1 Flash"),
        "access": _access(),
        "specs": {},
        "price_multiplier": 0.6,
    },
    {
        "scene": "text_generation",
        "display_name": "GLM-5.3 Flash",
        "upstream_model": "glm-5-3-flash-260828",
        "is_default": False,
        "sort_order": 30,
        "replaces": "doubao-1-5-pro-32k-250115",
        "capabilities": _caps(["text"], ["text"], "glm-5-3-flash", "GLM-5.3 Flash"),
        "access": _access(),
        "specs": {},
        "price_multiplier": 1.2,
    },
    # ---- 图像 ----
    {
        "scene": "image_generation",
        "display_name": "Seedream 5.0 Flash",
        "upstream_model": "doubao-seedream-5-0-flash-260915",
        "is_default": True,
        "sort_order": 10,
        "replaces": "doubao-seedream-3-0-t2i-250415",
        "capabilities": _seedream_caps("seedream-5-0-flash", "Seedream 5.0 Flash", max_pixels=4624220),
        "access": _access(),
        "specs": {
            # 打磨 6：5.0 的官方上限 4624220 装不下 4K（长边 4096），只给 1K / 2K
            "size": ["1K", "2K"],
            "ratio": ["1:1", "4:3", "3:4", "16:9", "9:16"],
            "count": [1, 2, 4],
        },
        "price_multiplier": 1.0,
    },
    {
        "scene": "image_generation",
        "display_name": "Seedream 5.0 Pro",
        "upstream_model": "doubao-seedream-5-0-pro-260628",
        "is_default": False,
        "sort_order": 20,
        "replaces": "doubao-seedream-3-0-t2i-250415-pro",
        "capabilities": _seedream_caps("seedream-5-0-pro", "Seedream 5.0 Pro", max_pixels=4624220),
        "access": _access(required_tier="vip"),
        "specs": {
            # 打磨 6：同上，5.0 Pro 也只有 1K / 2K（原来是 2K / 4K）
            "size": ["1K", "2K"],
            "ratio": ["1:1", "4:3", "3:4", "16:9", "9:16"],
            "count": [1, 2, 4],
        },
        "price_multiplier": 1.8,
    },
    {
        # 上一代的 4.0，实测真跑通过（见 HANDOFF「更早阶段」）。留在目录里当便宜档：
        # 不计倍率、不卡等级，免费用户也能选。
        "scene": "image_generation",
        "display_name": "Seedream 4.0",
        "upstream_model": "doubao-seedream-4-0-20260415",
        "is_default": False,
        "sort_order": 30,
        "capabilities": _seedream_caps("seedream-4-0", "Seedream 4.0", max_pixels=4096 * 4096),
        "access": _access(),
        "specs": {
            "size": ["1K", "2K"],
            "ratio": ["1:1", "4:3", "3:4", "16:9", "9:16"],
            "count": [1, 2, 4],
        },
        "price_multiplier": 0.6,
    },
    # ---- 视频 ----
    # 注意：视频单次真跑要钱又要几分钟，这批 id 只按「新代 id 才开通」的规律挑的，
    # 没真跑过。第一次用的时候如果报 404，按同样规律换更新的 seedance id。
    {
        "scene": "video_generation",
        "display_name": "Seedance 2.5",
        "upstream_model": "doubao-seedance-2-5-260628",
        "is_default": True,
        "sort_order": 10,
        "replaces": "doubao-seedance-1-0-pro-250528",
        "capabilities": _video_caps(
            ["text", "image"],
            ["video"],
            "seedance-2-5",
            "Seedance 2.5",
            prompt_profile="seedance",
        ),
        "access": _access(),
        "specs": {
            "resolution": ["480p", "720p", "1080p"],
            "ratio": ["16:9", "9:16", "1:1"],
            "duration": [4, 5, 8, 10, 12],
            "ref_mode": ["first_frame", "reference_image"],
        },
        "price_multiplier": 1.0,
    },
    {
        "scene": "video_generation",
        "display_name": "Seedance 2.0 Mini",
        "upstream_model": "doubao-seedance-2-0-mini-260615",
        "is_default": False,
        "sort_order": 20,
        "replaces": "doubao-seedance-1-0-lite-t2v-250428",
        "capabilities": _video_caps(
            ["text", "image"],
            ["video"],
            "seedance-2-0-mini",
            "Seedance 2.0 Mini",
            prompt_profile="seedance",
        ),
        "access": _access(),
        "specs": {
            "resolution": ["480p", "720p"],
            "ratio": ["16:9", "9:16"],
            "duration": [4, 5, 8],
            "ref_mode": ["first_frame"],
        },
        "price_multiplier": 0.5,
    },
    # ---- 语音合成（漫剧配音）----
    # 走方舟 OpenAI 兼容的 POST /audio/speech，返回音频字节流。
    # upstream_model 要填控制台上「语音合成」接入点的 model id。
    # 注意：本账号的 /models 列表里一个 tts/speech 都没有，说明这串 key 没开通语音合成。
    # 下面两个 id 先留着占位，等控制台开通语音合成接入点后换成真实 id 即可。
    {
        "scene": "audio_generation",
        "display_name": "Doubao 语音合成",
        "upstream_model": "doubao-tts-250520",
        "is_default": True,
        "sort_order": 10,
        "capabilities": _caps(["text"], ["audio"], "doubao-tts", "Doubao 语音合成"),
        "access": _access(),
        "specs": {
            "voice": VOICE_KEYS,
            "speed": {"min": 0.5, "max": 2.0, "default": 1.0},
            "format": ["mp3", "wav"],
        },
        "price_multiplier": 0.3,
    },
    {
        "scene": "audio_generation",
        "display_name": "Doubao 语音合成（情感版）",
        "upstream_model": "doubao-tts-emotion-250520",
        "is_default": False,
        "sort_order": 20,
        "capabilities": _caps(["text"], ["audio"], "doubao-tts-emotion", "Doubao 语音合成（情感版）"),
        "access": _access(required_tier="vip"),
        "specs": {
            "voice": VOICE_KEYS,
            "speed": {"min": 0.5, "max": 2.0, "default": 1.0},
            "format": ["mp3"],
        },
        "price_multiplier": 0.8,
    },
]


# ---------------------------------------------------------------- 模型清单（渠道 ↔ 展示哪些模型）
#
# 上游只给一串模型 id（`doubao-seedream-3-0-t2i-250415` 这种），既不告诉你
# 它属于哪个场景，也不管你想不想让它出现在选择器里。所以分两步：
#   1. `discover_upstream_models` 去上游把 id 拉回来（只读，不改库）；
#   2. 用户挑几个 `create_entry` 落成 ModelEntry —— 这一步才决定「展示哪些」。
# 猜场景只是把默认值填好，猜错了用户在弹窗里改一下就行。

# 顺序敏感：先认最专有的词，最后才兜到文本（文本是绝大多数模型的归宿）。
SCENE_HINTS: list[tuple[str, tuple[str, ...]]] = [
    ("image_generation", ("seedream", "seededit", "t2i", "text2image", "-image", "flux", "dall")),
    ("video_generation", ("seedance", "t2v", "i2v", "text2video", "-video", "kling", "wan2")),
    ("audio_generation", ("tts", "speech", "voice", "audio", "ace-step", "acestep", "music")),
]


def guess_scene(model_id: str) -> str:
    """按模型 id 猜场景，猜不出来当文本模型。"""
    from app.services.video_prompt_profiles import H3, infer_video_prompt_profile

    low = (model_id or "").lower()
    if infer_video_prompt_profile(low, None) == H3.name:
        return "video_generation"
    for scene, words in SCENE_HINTS:
        if any(w in low for w in words):
            return scene
    return "text_generation"


def _scene_template(scene: str) -> dict:
    """拿同场景的种子模型当模板 —— 新加进来的模型也就有同样的规格旋钮。"""
    for spec in DEFAULT_MODELS:
        if spec["scene"] == scene and spec.get("is_default"):
            return spec
    return {}


def entry_defaults(scene: str, upstream_model: str, display_name: str) -> dict:
    """补全一个 ModelEntry 的结构字段。

    只借模板的 capabilities / specs（那是「这个场景要哪些旋钮」，跟具体模型无关）；
    price_multiplier 一律给 1.0 —— 拿别人的倍率顶上就是编数据了。
    """
    from app.services.ark import chenyu

    tpl = _scene_template(scene)
    caps = dict(tpl.get("capabilities") or {})
    # 打磨 6：模板（默认图像条目 = Seedream 5.0 Flash）上的像素范围和 Seedream 版本是那一个模型自己的，
    # 抄给新加的模型就是编数据（ep- 接入点、4.0 都会被当成 5.0 夹）。新条目按模型 id 认，认不出再到设置里选。
    for own in ("min_image_pixels", "max_image_pixels", "seedream_generation"):
        caps.pop(own, None)
    caps["model_alias"] = upstream_model
    caps["display_name"] = display_name
    if scene == "video_generation" and upstream_model == chenyu.MODEL:
        return {
            "capabilities": _video_caps(
                ["text", "image", "audio"], ["video"], upstream_model, display_name, prompt_profile="h3",
            ),
            "specs": {
                "ratio": list(chenyu.RATIOS), "resolution": list(chenyu.RESOLUTIONS),
                "duration": list(range(3, 16)), "ref_mode": ["reference_image"],
            },
            "price_multiplier": 1.0,
        }
    if scene == "text_generation" and upstream_model == "codex-text":
        return {
            "capabilities": {
                **_caps(["text"], ["text"], upstream_model, display_name),
                "structured_output_methods": ["json_mode"],
            },
            "specs": {},
            "price_multiplier": 1.0,
        }
    if scene == "image_generation" and upstream_model == "codex-image":
        return {
            "capabilities": {
                **_caps(["text", "image"], ["image"], upstream_model, display_name),
                "image_protocol": "codex_local",
                "size_policy": "ratio_only",
            },
            "specs": {"ratio": ["1:1", "16:9", "9:16", "4:3", "3:4"]},
            "price_multiplier": 1.0,
        }
    if upstream_model == "muse-spark" and scene == "text_generation":
        return {
            "capabilities": {
                "model_alias": upstream_model, "display_name": display_name,
                "input_formats": ["text"], "output_formats": ["text"],
                "text_protocol": "muse2api",
            },
            "specs": {}, "price_multiplier": 1.0,
        }
    if upstream_model in ("muse-image", "muse-video"):
        kind = "image" if upstream_model == "muse-image" else "video"
        if scene == f"{kind}_generation":
            caps = {
                "model_alias": upstream_model,
                "display_name": display_name,
                "input_formats": ["text", "image"],
                "output_formats": [kind],
                f"{kind}_protocol": "muse2api",
            }
            specs = {"ratio": ["1:1", "16:9", "9:16", "4:3", "3:4"]}
            if kind == "video":
                caps["prompt_profile"] = "muse"
                specs = {"ratio": ["16:9", "9:16"], "duration": [5, 6, 8, 10],
                         "ref_mode": ["first_frame", "reference_image"]}
            return {"capabilities": caps, "specs": specs, "price_multiplier": 1.0}
    if scene == "video_generation":
        # Runtime resolves this from the actual transport unless it is an
        # explicit seed/override. Never persist a guessed profile here.
        caps.pop("prompt_profile", None)
    specs = dict(tpl.get("specs") or {})
    if scene == "image_generation" and isinstance(specs.get("size"), list):
        # 模板（5.0 Flash）只有 1K / 2K 是因为 5.0 装不下 4K；新加的模型先给全三档，
        # 下发时再按它的代际去掉装不下的（image_size_preview.specs_with_size_preview），4.0 / ep- 选了 4.0 才有 4K
        specs["size"] = ["1K", "2K", "4K"]
    return {
        "capabilities": caps,
        "specs": specs,
        "price_multiplier": 1.0,
    }


# Mock 模式下的演示清单：形状和真上游一致，前端链路能整条跑通。
# id 用的是本账号真能调通的那批，免得演示时跟真上游对不上。
MOCK_UPSTREAM_MODELS: list[dict] = [
    {"id": "doubao-seed-2-1-pro-260915", "owned_by": "volcengine"},
    {"id": "deepseek-v4-1-flash-260910", "owned_by": "deepseek"},
    {"id": "glm-5-3-flash-260828", "owned_by": "zhipu"},
    {"id": "doubao-seedream-5-0-flash-260915", "owned_by": "volcengine"},
    {"id": "doubao-seedream-5-0-pro-260628", "owned_by": "volcengine"},
    {"id": "doubao-seedance-2-5-260628", "owned_by": "volcengine"},
    {"id": "doubao-seedance-2-0-mini-260615", "owned_by": "volcengine"},
]

# 上游可能返回几百条，全塞给前端没意义
DISCOVER_LIMIT = 200


def _candidate_paths(base_url: str) -> list[str]:
    """OpenAI 兼容的列表接口是 `{base}/models`。

    base 已经带版本段（`.../api/v3`）时只试 `models`；没带再多试 `v1/models`。
    末尾统一补一条 `skills/models`：聚合站（1k888 / lk888 这类）的 `/models` 会回一个
    空列表，真正的目录在 `/v1/skills/models`（实测 2026-10-13：yunyun 那条渠道就是），
    不补这一条会误报成「接口通了，但返回里没有模型 id」。
    """
    base = (base_url or "").rstrip("/").lower()
    tail = base.rsplit("/", 1)[-1]
    if tail in ("v1", "v2", "v3", "v4") or tail.isdigit():
        return ["models", "skills/models"]
    return ["models", "v1/models", "skills/models"]


def _normalize_models(data: object) -> list[dict]:
    """上游返回形态五花八门，统一成 [{id, owned_by}]。"""
    rows: object = data
    if isinstance(data, dict):
        rows = data.get("data") or data.get("models") or data.get("items") or []
    out: list[dict] = []
    seen: set[str] = set()
    for r in rows if isinstance(rows, list) else []:
        if isinstance(r, str):
            mid, owner = r, None
        elif isinstance(r, dict):
            mid = r.get("id") or r.get("model") or r.get("name")
            owner = r.get("owned_by") or r.get("provider")
        else:
            continue
        if not mid or str(mid) in seen:
            continue
        seen.add(str(mid))
        out.append({"id": str(mid), "owned_by": owner})
    return out


def _availability_note(data: object) -> str:
    """聚合站会在每条模型上标 `available_for_this_key`。

    本 key 一把都没勾时，模型清单照样是满的 —— 不把这件事说出来，用户只会看到
    「拉到了模型」然后每次调用都 403（实测 2026-10-13 yunyun 那把 key：180 个模型
    全部 available_for_this_key=false）。"""
    if not isinstance(data, dict):
        return ""
    rows = data.get("models")
    if not isinstance(rows, list) or not rows:
        return ""
    flags = [
        r.get("available_for_this_key")
        for r in rows
        if isinstance(r, dict) and isinstance(r.get("available_for_this_key"), bool)
    ]
    if not flags:
        return ""
    usable = sum(1 for f in flags if f)
    if usable == 0:
        return f"上游列了 {len(flags)} 个模型，但这把 key 一个都没勾选，调用会报 403"
    return f"本 key 可用 {usable}/{len(flags)}"


async def discover_upstream_models(
    provider: ModelProvider, *, ignore_mock: bool = False
) -> dict:
    """去上游把模型 id 列回来。**不抛异常** —— 拉不到也是一种结果，前端要显示原因。

    配置期拉取要看到这条渠道自己的模型：只有**显式**选了「演示素材」才回 mock 清单；
    `auto` 跟随全局只用于生成链路，不能让 Agnes 这类真实渠道也顶成方舟的演示清单。
    `ignore_mock=True` 用于「连通性检测」：那是要真连一次看看通不通，无条件绕开演示。
    """
    from app.services.ark import ArkError, ArkClient  # 放函数内，避免模块级循环导入
    from app.services.providers import normalize_mock_mode

    base = (provider.base_url or "").strip()
    if provider.key == "gemini-desktop" and base == "shotfilm://gemini":
        from app.services import desktop_gemini

        if not desktop_gemini.installed(get_settings()):
            return {"ok": False, "items": [], "error": "请使用 ShotFilm 桌面版"}
        if ignore_mock:
            try:
                info = await desktop_gemini.call("/check")
            except ArkError as exc:
                return {"ok": False, "items": [], "error": str(exc)}
            if info["state"] != "connected":
                return {"ok": False, "items": [], "error": info.get("detail") or "请先登录 Gemini 内置"}
        items = _normalize_models(["gemini-web", "gemini-web-image"])
        return {"ok": True, "count": len(items), "items": items, "source": "desktop"}
    if not base:
        return {"ok": False, "error": "这条渠道还没填 Base URL", "items": [], "tried": []}
    if not (provider.api_key_enc or "").strip():
        return {"ok": False, "error": "这条渠道还没配 API Key，拉不动模型列表", "items": [], "tried": []}

    if not ignore_mock and normalize_mock_mode(provider.mock_mode) == "on":
        return {
            "ok": True,
            "mock": True,
            "items": MOCK_UPSTREAM_MODELS,
            "tried": [],
            "note": "Mock 模式：返回的是演示清单，不是这条渠道的真实模型",
        }

    # 显式传 base_url / api_key，锁定「这条渠道」，而不是当前生效的那条
    client = ArkClient(base_url=base, api_key=provider.api_key_enc, mock=False)
    tried: list[str] = []
    last_err = ""
    last_status = 0
    best_items: list[dict] = []
    best_data: object = None
    best_path = ""
    # 本机桥接只提供 /models，探测其他路径会把真实错误覆盖成 404。
    paths = ["models"] if provider.key == "codex-local" else _candidate_paths(base)
    for path in paths:
        tried.append(client._url(path))
        try:
            data = await client.request("GET", path, retries=1, read_sec=25.0)
        except ArkError as exc:
            last_err = str(exc)
            last_status = getattr(exc, "status_code", 0) or 0
            continue
        items = _normalize_models(data)
        if len(items) > len(best_items):
            best_items = items
            best_data = data
            best_path = path
        if not items:
            last_err = "接口通了，但返回里没有模型 id"

    if best_items:
        out = {
            "ok": True,
            "items": best_items[:DISCOVER_LIMIT],
            "tried": tried,
            "count": len(best_items),
            "source": best_path,
        }
        note = _availability_note(best_data)
        if note:
            out["note"] = note
        return out
    out: dict = {
        "ok": False,
        "error": last_err or "上游没有返回模型列表",
        "items": [],
        "tried": tried,
    }
    if last_status:
        out["status"] = last_status
    return out


async def test_provider_connection(provider: ModelProvider) -> dict:
    """真连一次上游，判断这条渠道到底通不通。

    「配置完没生效」有一半是渠道本身就不通：地址写错是 404，Key 失效是 401。
    与其让人对着表格猜，不如点一下就把断在哪一层说清楚。
    """
    from app.services.ark import ArkClient  # noqa: F401  —— 仅为触发子模块导入

    settings = get_settings()
    data = await discover_upstream_models(provider, ignore_mock=True)
    data["provider_key"] = provider.key
    data["base_url"] = (provider.base_url or "").strip()
    data["has_key"] = bool((provider.api_key_enc or "").strip())

    if not data.get("ok"):
        status = data.get("status") or 0
        if provider.key == "codex-local":
            if status == 422:
                data["hint"] = "找不到本机 Codex 程序，请检查 CODEX_IMAGE_BIN。"
            elif status == 404:
                data["hint"] = "请检查本机地址和 CODEX_IMAGE_TOKEN 是否与渠道密钥一致。"
            return data
        if status == 404:
            data["hint"] = "地址不对：这个路径上游不认。火山方舟的 Base URL 应该是 /api/v3 结尾。"
        elif status == 401:
            data["hint"] = "Key 不对：上游拒绝了这次鉴权，检查这条渠道里填的 API Key。"
        elif status == 403:
            data["hint"] = "Key 有效但没权限：这个 Key 可能没开通对应模型。"
        else:
            data["hint"] = "没连上：检查 Base URL、Key 和本机网络。"
        # 地址明显不是标准写法时，顺手把正确的那个递过去，省得人肉拼
        # 地址明显不是标准写法时，顺手把正确的那个递过去，省得人肉拼。
        # 已经以 /v1 /v3 这类版本段结尾的渠道（Agnes / lk888 这种 OpenAI 兼容站）不递 ——
        # 把火山方舟的地址塞给它们只会把人带偏（用户 2026-10-13 截图里那句
        # 「换成这个地址」就指错了）。
        base_now = (provider.base_url or "").strip().rstrip("/")
        tail = base_now.rsplit("/", 1)[-1].lower()
        versioned = tail in ("v1", "v2", "v3", "v4") or tail.isdigit()
        canonical = (settings.ark_base_url or "").rstrip("/")
        if canonical and not versioned and base_now != canonical:
            data["suggest_base_url"] = canonical

    return data


# ---------------------------------------------------------------- ModelEntry 增删改（服务层，两个路由共用）

async def list_entries(session: AsyncSession, provider_key: str | None = None) -> list[ModelEntry]:
    stmt = select(ModelEntry)
    if provider_key:
        stmt = stmt.where(ModelEntry.provider_key == provider_key)
    stmt = stmt.order_by(ModelEntry.scene.asc(), ModelEntry.sort_order.asc(), ModelEntry.created_at.asc())
    return list((await session.execute(stmt)).scalars().all())


async def clear_default(session: AsyncSession, scene: str, keep_id: str | None) -> None:
    """一个**场景**只能有一个默认模型（跨渠道唯一）。

    以前这里按 (场景, 渠道) 清，而 `resolve()` 在没带 model_str 时是**跨渠道**
    按 (is_default desc, sort_order asc) 取一条 —— 于是在两个渠道各有一个默认时，
    列表里会并列出现多条「默认」，用户根本看不出到底哪条生效（图33 遗留问题）。
    口径统一到「场景唯一」之后，`is_default` 就是真兜底，`list_available()`
    算出的 `is_winner` 永远与它落在同一条上。
    """
    rows = (
        await session.execute(select(ModelEntry).where(ModelEntry.scene == scene))
    ).scalars().all()
    for r in rows:
        if keep_id and r.id == keep_id:
            continue
        r.is_default = False


async def create_entry(session: AsyncSession, **fields: object) -> ModelEntry:
    row = ModelEntry(**fields)
    session.add(row)
    if row.is_default:
        await clear_default(session, row.scene, None)
    await session.flush()
    return row


async def patch_entry(session: AsyncSession, entry_id: str, data: dict) -> ModelEntry | None:
    row = await session.get(ModelEntry, entry_id)
    if row is None:
        return None
    if data.get("is_default"):
        await clear_default(session, row.scene, row.id)
    for k, v in data.items():
        setattr(row, k, v)
    await session.flush()
    return row


async def delete_entry(session: AsyncSession, entry_id: str) -> bool:
    row = await session.get(ModelEntry, entry_id)
    if row is None:
        return False
    await session.delete(row)
    return True


async def delete_entries_for_provider(
    session: AsyncSession, provider_key: str
) -> int:
    """清空一条渠道在模型清单里的全部配置，返回删掉几条。"""
    rows = await list_entries(session, provider_key)
    for row in rows:
        await session.delete(row)
    await session.flush()
    return len(rows)


async def seed_defaults(session: AsyncSession, *, include_ark: bool = True) -> None:
    """只在**第一次初始化**时种一枚默认目录，之后永不再补。

    以前每次启动都把 DEFAULT_MODELS 里缺失的行补回来：用户清空目录后一重启，
    一整批默认模型就又都回来了，等于「配了也白配」。现在靠 AppSetting 里的一个
    标记锁死「只种一次」：
      - 标记在      → 直接返回，绝不碰用户当前配置；
      - 标记不在但目录已有模型（升级上来的老库）→ 只补标记、不动数据；
      - 都没有        → 首次初始化，种一遍默认目录。

    `replaces` 的改指向只在首次初始化时可能用到（老库走上面第二条，不参与），
    保留它只是为了全新库也能对齐当前接入点 id。
    """
    if await session.get(AppSetting, SEED_MARKER_KEY) is not None:
        return
    has_entries = (
        await session.execute(select(ModelEntry.id).limit(1))
    ).scalar_one_or_none() is not None
    if has_entries:
        session.add(
            AppSetting(
                key=SEED_MARKER_KEY,
                value={"v": True},
                description="模型目录是否已初始化（只种一次）",
            )
        )
        await session.flush()
        logger.info("种子：目录已有数据，跳过默认模型，仅标记已初始化")
        return
    if not include_ark:
        session.add(
            AppSetting(
                key=SEED_MARKER_KEY,
                value={"v": True},
                description="模型目录是否已初始化（只种一次）",
            )
        )
        await session.flush()
        return
    provider = (
        await session.execute(select(ModelProvider).where(ModelProvider.key == "ark"))
    ).scalar_one_or_none()
    if provider is None:
        session.add(ModelProvider(**DEFAULT_PROVIDER))
        await session.flush()
        logger.info("种子：创建默认渠道 ark")

    rows = (await session.execute(select(ModelEntry))).scalars().all()
    # 键必须带 provider_key：两个渠道各有一条同名模型时（历史库里 ark 与
    # ark-second 都有 doubao-seedance-1-0-pro-250528），只用 (scene, upstream_model)
    # 做键会让 dict 塌掉一条，`replaces` 就改到了另一个渠道的行上。
    by_key: dict[tuple[str, str, str], ModelEntry] = {
        (m.provider_key, m.scene, m.upstream_model): m for m in rows
    }

    def release_default(scene: str, keep: ModelEntry | None) -> None:
        """种子声明的默认位是排他的：**一个场景只留一个 is_default**（跨渠道）。

        不这么做会留下两个默认行，而 resolve() 按 (is_default desc, sort_order asc)
        取第一条 —— 并列时谁生效就成了掷骰子。与 clear_default() 同口径。
        """
        for other in rows:
            if other is not keep and other.scene == scene:
                other.is_default = False

    added = 0
    retargeted = 0
    for spec in DEFAULT_MODELS:
        spec = dict(spec)
        old_id = spec.pop("replaces", None)
        provider_key = spec.pop("provider_key", "ark")
        key = (provider_key, spec["scene"], spec["upstream_model"])
        if key in by_key:
            continue  # 已经就位，别动用户改过的
        target = by_key.get((provider_key, spec["scene"], old_id)) if old_id else None
        if target is not None:
            # 就地改指向：保留原行的 id 与用户改动，只换模型与随之而来的描述
            if spec.get("is_default"):
                release_default(spec["scene"], target)
            for field, value in spec.items():
                setattr(target, field, value)
            by_key.pop((provider_key, spec["scene"], old_id), None)
            by_key[key] = target
            retargeted += 1
            continue
        row = ModelEntry(provider_key=provider_key, enabled=True, **spec)
        if row.is_default:
            release_default(row.scene, None)
        session.add(row)
        rows.append(row)
        by_key[key] = row
        added += 1

    # 存量并列默认的自愈。写入路径（clear_default）与上面的 release_default 都已是
    # 「场景唯一」，但那些只在**新插 / 改指向**时跑 —— 已就位的老行不会被碰到
    # （第 684 行 `continue`），于是 ark 与 ark-second 各留一条 is_default 时，
    # 库里长期并存两条「默认」，ChannelModelsModal 就并列显示两个「默认」徽标
    # （图33 遗留问题：看不出哪条生效，也没法把另一条设成默认）。
    # 按 resolve() 的同一口径（is_default 优先、再比 sort_order）保留胜者、清掉其余，
    # 让 is_default 与 is_winner 永远落在同一条上。**不改变「谁生效」的结果**。
    deduped = 0
    for scene in {m.scene for m in rows if m.is_default}:
        dups = [m for m in rows if m.scene == scene and m.is_default]
        if len(dups) > 1:
            keep = min(dups, key=lambda m: m.sort_order or 0)
            for m in dups:
                if m is not keep:
                    m.is_default = False
                    deduped += 1
    if added or retargeted or deduped:
        await session.flush()
        logger.info(
            "种子：新增 %d 个模型，改指向 %d 个，清理并列默认 %d 条",
            added,
            retargeted,
            deduped,
        )
    # 种上标记：以后无论目录被改成什么样，这个库都不会再自动补默认模型。
    session.add(
        AppSetting(
            key=SEED_MARKER_KEY,
            value={"v": True},
            description="模型目录是否已初始化（只种一次）",
        )
    )
    await session.flush()


async def ensure_ace_music(session: AsyncSession) -> None:
    """确保 ACE Music 渠道与模型存在，但绝不覆盖用户已有配置。

    旧数据库的模型种子标记已经存在，不能靠首次初始化补这一条。
    渠道没有 Key 时仍会保留在设置里，便于用户直接填写；模型列表会自动隐藏，
    配好 Key 后无需重启即可出现在音频生成节点中。
    """
    provider = (
        await session.execute(
            select(ModelProvider).where(ModelProvider.key == ACE_MUSIC_PROVIDER["key"])
        )
    ).scalar_one_or_none()
    if provider is None:
        session.add(ModelProvider(**ACE_MUSIC_PROVIDER))
        await session.flush()

    entry = (
        await session.execute(
            select(ModelEntry).where(
                ModelEntry.provider_key == ACE_MUSIC_MODEL["provider_key"],
                ModelEntry.scene == ACE_MUSIC_MODEL["scene"],
                ModelEntry.upstream_model == ACE_MUSIC_MODEL["upstream_model"],
            )
        )
    ).scalar_one_or_none()
    if entry is None:
        # 早期接入按错误 id 建过条目；ACE 的 /models 返回的是 v1.5。
        entry = (
            await session.execute(
                select(ModelEntry).where(
                    ModelEntry.provider_key == ACE_MUSIC_MODEL["provider_key"],
                    ModelEntry.scene == ACE_MUSIC_MODEL["scene"],
                    ModelEntry.upstream_model == "acemusic/acestep-v15-turbo",
                )
            )
        ).scalar_one_or_none()
        if entry is not None:
            entry.upstream_model = ACE_MUSIC_MODEL["upstream_model"]
            await session.flush()
    if entry is None:
        session.add(ModelEntry(enabled=True, **ACE_MUSIC_MODEL))
        await session.flush()


def model_availability(
    provider_key: str | None,
    provider_rows: dict,
    usable: set[str],
    env_ok: bool,
) -> tuple[bool, bool, str | None]:
    """一条模型行在列表里怎么显示：返回 (是否下发, 能不能用, 不能用的原因)。

    - 渠道启用且有 Key（或演示渠道）→ 能用；
    - 渠道还在但没配 Key → 「未配置」，停用 → 「渠道已停用」：照样下发，前端置灰，
      让用户知道「配上就能用」，而不是像能用一样选上去再报错；
    - 渠道已被删除 → 不下发（数据库里不删，只在列表里藏起来）。
      例外：一条可用渠道都没有、但 .env 配了 ARK_API_KEY —— 这种部署本来就靠 .env 走上游，
      老行为不能改。
    - 没写渠道的行：有任何可用渠道或 .env 可用就算能用。
    """
    pk = (provider_key or "").strip()
    if not pk:
        return (True, True, None) if (usable or env_ok) else (True, False, "未配置")
    if pk in usable:
        return True, True, None
    row = provider_rows.get(pk)
    if row is None:
        if not usable and env_ok:
            return True, True, None
        return False, False, "渠道已删除"
    if not getattr(row, "enabled", True):
        return True, False, "渠道已停用"
    if pk == "gemini-desktop" and row.base_url == "shotfilm://gemini":
        return True, False, "请先登录 Gemini"
    return True, False, "未配置"


def _personal_entry(provider: str, scene: str) -> ModelEntry:
    label, text, image = linked_models.PROVIDERS[provider]
    is_image = scene == "image_generation"
    upstream = image if is_image else text
    name = f"{label} · {'文生图' if is_image else '文本'}"
    caps = _caps(["text"], ["image" if is_image else "text"], upstream, name)
    if is_image:
        caps.update(size_policy="ratio_only", input_protocols=["images_generations"])
    return ModelEntry(
        id=provider, provider_key=provider, scene=scene, display_name=name, upstream_model=upstream,
        enabled=True, is_default=False, sort_order=0, capabilities=caps, access={},
        specs={"ratio": ["1:1", "16:9", "9:16", "4:3", "3:4"]} if is_image else {},
    )


async def list_available(session: AsyncSession, user: User, scene: str) -> dict:
    """按场景下发模型，并标注当前用户是否有权限。"""
    rows = (
        await session.execute(
            select(ModelEntry)
            .where(ModelEntry.scene == scene, ModelEntry.enabled.is_(True))
            .order_by(ModelEntry.sort_order.asc(), ModelEntry.created_at.asc())
        )
    ).scalars().all()

    # 指向已删渠道的模型行别下发：选中它只会回落到别的渠道再报 503，
    # 用户看到的是「上游服务异常」，根本猜不到是渠道没了（实测 ark 渠道被删后那几条还在）。
    # 以前：有可用渠道时直接藏掉不可用的行，一条可用渠道都没有时全部原样下发 ——
    # 结果没配 Key 时「Doubao Seed 2.1 Pro」看起来像能用。现在统一按渠道状态标注：
    # 已删渠道的行不下发；没配 Key / 停用的照样下发但标「未配置」，前端置灰。
    usable = providers.usable_channel_keys()
    prov_rows = (await session.execute(select(ModelProvider))).scalars().all()
    prov_by_key = {p.key: p for p in prov_rows}
    settings = get_settings()
    env_ok = bool((settings.ark_api_key or "").strip())
    status_of: dict[str, tuple[bool, str | None]] = {}
    kept = []
    for m in rows:
        visible, ok, reason = model_availability(m.provider_key, prov_by_key, usable, env_ok)
        if ok and m.provider_key == "codex-local":
            if not settings.codex_image_token:
                ok, reason = False, "请配置本机 CODEX_IMAGE_TOKEN"
            elif resolve_codex_binary(settings.codex_image_bin) is None:
                ok, reason = False, "找不到本机 Codex 程序，请检查 CODEX_IMAGE_BIN"
        if visible:
            kept.append(m)
            status_of[m.id] = (ok, reason)
    rows = kept

    user_rank = user.plan_rank()
    # 渠道展示名：同一场景下可能同时挂着 ark / ark-second 两个渠道的同名模型，
    # 下拉里要能看出是哪条通道 —— 以前给所有条目写死「火山方舟」，根本分不出。
    channel_name = {p.key: (p.name or p.key) for p in prov_rows}

    # 真正会兜底的那一条：`resolve()` 在 model_str 为空时按 (is_default desc, sort_order asc)
    # 跨渠道取一条。默认位现在是**场景唯一**的（见 clear_default），正常情况下
    # is_default 就一条；这里仍用与 resolve() 逐字同口径的算法算胜者，
    # 是为了在历史数据还留着并列默认时也能如实标出「哪条真的生效」（图33 遗留问题）。
    # 只比 enabled 的行 —— resolve() 的查询里带着 enabled 条件，胜者也必须从同一集合里挑。
    # 未配置的行不参与：它被选成兜底只会报错。
    winner_pool = [m for m in rows if m.enabled and status_of[m.id][0]]
    winner_str = (
        min(winner_pool, key=lambda m: (not m.is_default, m.sort_order or 0)).model_str
        if winner_pool
        else None
    )
    # B1：图像模型的 specs 上挂 size_pixels（档位 → 画幅 → 实际像素），和出图时发给上游的尺寸同口径
    from app.services.image_size_preview import specs_with_size_preview

    def _specs_out(m: ModelEntry) -> dict:
        prov = prov_by_key.get(m.provider_key or "")
        return specs_with_size_preview(m, getattr(prov, "protocol", None) or "ark")

    # 只给已配对的账号追加，永远不参与上面的全站默认选择。
    if scene in linked_models.SCENES and not getattr(settings, "desktop_mode", False):
        from app.services import personal_gemini

        if personal_gemini.paired(getattr(user, "id", None)):
            for key, (label, _, _) in linked_models.PROVIDERS.items():
                entry = _personal_entry(key, scene)
                ok = personal_gemini.connected(user.id, key.split("-")[0])
                rows.append(entry)
                channel_name[key] = label
                status_of[entry.id] = (ok, None if ok else f"请打开已配对的桌面版，检查{label}的授权和登录")

    models = []
    for m in rows:
        access = dict(m.access or {})
        required = access.get("required_tier")
        allowed = True
        if required:
            from app.models.user import PLAN_ORDER

            try:
                allowed = user_rank >= PLAN_ORDER.index(required)
            except ValueError:
                allowed = False
        ok, reason = status_of[m.id]
        if not ok:
            # 选择器、「先配置视频模型」检查等都只认 access.allowed，这里一并置 False
            allowed = False
        access["allowed"] = allowed
        access["required_tier"] = required
        access["unavailable_reason"] = reason

        caps = dict(m.capabilities or {})
        if m.model_str == "codex-local:codex-text":
            model = settings.codex_text_model or "Codex 默认模型"
            tier = getattr(settings, "codex_text_service_tier", "")
            effort = settings.codex_text_reasoning_effort
            if tier == "fast":
                tier = "加速"
                effort = "轻度" if effort == "low" else effort
            caps["runtime_label"] = " · ".join(filter(None, (model, effort, tier)))
        elif m.model_str == "codex-local:codex-image":
            caps["runtime_label"] = "内置生图 · 版本由 Codex 决定"

        models.append(
            {
                "name": m.display_name,
                "provider": channel_name.get(m.provider_key) or m.provider_key or "火山方舟",
                "provider_key": m.provider_key,
                "model_name": m.upstream_model,
                "model_str": m.model_str,
                "is_default": m.is_default,
                # 场景内**实际胜出**的一条（不选模型时的兜底）。只有它为 True 时才算真兜底。
                "is_winner": m.model_str == winner_str,
                # 渠道层面能不能用（和会员等级无关）：False 时前端标「未配置」并置灰
                "available": ok,
                "unavailable_reason": reason,
                "provider_has_key": bool(
                    getattr(prov_by_key.get(m.provider_key or ""), "api_key_enc", None)
                ),
                "capabilities": caps,
                "access": access,
                "specs": _specs_out(m),
                "price_multiplier": float(m.price_multiplier or 1.0),
            }
        )

    return {
        "tier_names": TIER_NAMES,
        "models": models,
        "plan": user.plan,
        "plan_label": PLAN_LABELS.get(user.plan, user.plan),
        # 这个场景一条能用的都没有 → 前端给「去配置模型服务」的提示
        "any_available": any(x["available"] for x in models),
    }


async def resolve(session: AsyncSession, model_str: str | None, *, scene: str | None = None) -> ModelEntry | None:
    """model_str (`ark:doubao-...`) → ModelEntry。找不到时回落到场景默认。"""
    from app.services.ark import chenyu

    usable = providers.usable_channel_keys()

    def is_usable(row: ModelEntry | None) -> bool:
        return bool(
            row is not None
            and (not usable or not row.provider_key or row.provider_key in usable)
        )

    if model_str and ":" in model_str:
        provider_key, upstream = model_str.split(":", 1)
        if provider_key in linked_models.PROVIDERS:
            from app.services.ark import ArkError

            if not getattr(get_settings(), "desktop_mode", False):
                for kind in linked_models.SCENES:
                    entry = _personal_entry(provider_key, kind)
                    if entry.upstream_model == upstream and (not scene or kind == scene):
                        return entry
            raise ArkError("此场景无法使用指定的个人桌面模型，请重新选择", status_code=409)
        row = (
            await session.execute(
                select(ModelEntry).where(
                    ModelEntry.provider_key == provider_key,
                    ModelEntry.upstream_model == upstream,
                    ModelEntry.enabled.is_(True),
                )
            )
        ).scalar_one_or_none()
        if upstream == chenyu.MODEL and scene == "video_generation" and (
            not row or provider_key not in usable or row.scene != scene
        ):
            # 不把明确指定的付费视频任务回落到其他渠道。
            return None
        if provider_key == "gemini-desktop" and (
            not row or provider_key not in usable or (scene and row.scene != scene)
        ):
            # 不把未登录、被停用或用错场景的内置 Gemini 请求发给其他渠道。
            return None
        if is_usable(row):
            # 场景对不上就不能用：查模型是按 provider + upstream 查的，不认场景。
            # 调用方把别的场景的模型传进来时（例如「生成本集」只带了一个 video_model），
            # 直接用会把视频模型发到 chat / 图像接口 → 上游 404 InvalidEndpointOrModel。
            # 宁可回落到该场景的默认，也不要拿一个场景不对的模型去打上游。
            if scene and row.scene != scene:
                logger.warning(
                    "模型 %s 属于 %s，不能用在 %s，改用该场景默认", model_str, row.scene, scene
                )
            else:
                return row

    if scene:
        stmt = select(ModelEntry).where(
            ModelEntry.scene == scene, ModelEntry.enabled.is_(True)
        )
        if usable:
            stmt = stmt.where(
                or_(
                    ModelEntry.provider_key.is_(None),
                    ModelEntry.provider_key == "",
                    ModelEntry.provider_key.in_(usable),
                )
            )
        row = (
            await session.execute(
                stmt.order_by(ModelEntry.is_default.desc(), ModelEntry.sort_order.asc()).limit(1)
            )
        ).scalar_one_or_none()
        if scene == "video_generation" and model_str and chenyu.is_entry(row) and model_str != row.model_str:
            # 旧项目指定的渠道失效时，不自动将素材转交晨羽付费生成。
            return None
        return row if is_usable(row) else None
    return None
