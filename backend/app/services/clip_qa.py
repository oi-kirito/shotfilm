"""片段成片的画面质检（出片后、进下一步前）。

背景：出片链路原先只验声音（对白静音，见 `comic.py` 的 `_DIALOGUE_MIN_MEAN_DB`），
画面全靠人眼。实测模型会自己长背景人影、把片名烧到招牌上、无理由推拉摇镜、人物
走形 —— 这些等整集导出才发现就晚了。按用户 2026-10-12 的决定：片段出片后先过一遍
画面质检，不过就重出；连续 3 次仍不过**卡住整集**，不静默跳过。

判定方式：抽 3 帧（10% / 50% / 90%）+ 提交时的首帧参考，交给多模态文本模型逐项判
布尔：

    person_count_ok      画面人数与分镜设定一致（背景多一个人影也算 false）
    identity_ok          人物与参考首帧是同一人（脸 / 发型 / 服装）
    camera_locked        三帧之间的机位运动连贯、单一方向，无抖动、无景别漂移
                        （2026-10-16 放开运镜；键名沿用旧名，语义已改）
    no_text_or_watermark 无可读文字 / 字幕 / 水印 / logo
    no_ghost_or_split    无叠影 / 重影 / 分屏 / 双胞胎

质检通道本身失败（探测不到时长、抽帧失败、接口报错、返回不是合法 JSON）一律返回
`None`，表示「无法判定」：调用方放行并记日志。质检抖动不该把整集卡死。
"""

from __future__ import annotations

import base64
import json
import logging
import re
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from starlette.concurrency import run_in_threadpool

from app.services import storage
from app.services.ark import chat as ark_chat

logger = logging.getLogger(__name__)

# 抽帧位置（占片长比例）。首/中/尾各一张，用来同时判「身份稳定」和「机位没动」。
FRAME_FRACTIONS = (0.1, 0.5, 0.9)

# 必须为 true 的判定项；缺一项或为 false 就算不过。
_KEYS = (
    "person_count_ok",
    "identity_ok",
    "camera_locked",
    "no_text_or_watermark",
    "no_ghost_or_split",
    "costume_ok",
    "no_extra_props",
    "anatomy_ok",
    "pose_ok",
    "species_ok",
)

_LABELS = {
    "person_count_ok": "画面人数与设定不符",
    "identity_ok": "人物与首帧参考不一致（脸/发型/服装漂移）",
    "camera_locked": "机位运动不连贯（抖动、无理由换机位或景别漂移）",
    "no_text_or_watermark": "画面出现可读文字/字幕/水印",
    "no_ghost_or_split": "画面出现叠影/重影/分屏",
    "costume_ok": "人物服装与参考图不一致（形制/颜色/腰带/鞋履被改）",
    "no_extra_props": "画面新增了未声明的道具或配饰",
    "anatomy_ok": "人物或动物结构不完整（无头、断肢、身体挂接或融合）",
    "pose_ok": "出现 T-pose / A-pose 或僵硬绑定姿势",
    "species_ok": "非人物种的形态发生漂移",
    "shot_size_ok": "画面取景与设定景别不符（人物全身入画或比例明显偏大偏小）",
}

_STATIC_CLIP_ISSUE = "画面几乎静止：全片缺少可见的人物动作、表演变化或有效运镜"

_QA_SYSTEM = """你是漫剧出片的画面质检员。

用户会给你一段分镜设定，以及按顺序排列的图片：若第一张是**提交时的首帧参考**，
后面标注时间的图片是从成片里按时间顺序抽的帧。

逐项判定并**只输出 JSON**：

{
  "person_count_ok": true,
  "identity_ok": true,
  "camera_locked": true,
  "no_text_or_watermark": true,
  "no_ghost_or_split": true,
  "costume_ok": true,
  "no_extra_props": true,
  "anatomy_ok": true,
  "pose_ok": true,
  "species_ok": true,
  "issues": ["每条一句话，指出具体问题；没有问题就给空数组"]
}

判定口径：

- person_count_ok：画面里出现的人数与分镜设定一致。分镜若明确写出【背景群演】，
  这些声明的群演不算多余人，只核对主要角色数量与群演是否大体符合声明；未声明的
  背景人影 / 虚焦人形 / 剪影 / 成群路人仍算 false。
  多镜片段按每张成片抽帧的时间，对照该时刻的镜头人数；不能把全段演员并集当作
  每帧人数，正反打或反应镜只出现本镜声明的角色是正确的。
- identity_ok：抽帧里的人物与首帧参考是同一张脸、同一发型、同一套服装、同一套配饰。
  **只判身份**。人物在这一段里睁眼 / 闭眼、睡着 / 醒来、换表情、换口型、改姿态、
  做动作、随身物件被挪动，都是分镜要求的正常变化，不算 identity_ok 失败。
  首帧图与分镜设定打架时（例：设定写「闭眼熟睡、领带歪到耳后」，首帧图却是睁眼、
  领带正常垂着），**以分镜设定为准**判断抽帧：抽帧里人物符合设定就算 true，
  不要拿首帧图的状态去否掉它。真的换了另一张脸 / 另一个发型 / 另一套服装才算 false。
  没有参考图时这一项按 true。
- camera_locked（已放开运镜，这项只判「运动是否可控」）：把三张抽帧按时间顺序连起来看。
  分镜设定里写明的运镜（推近 / 拉远 / 摇镜 / 移镜 / 升降 / 环绕 / 跟随）是**允许的**：
  只要运动是连贯的、单一方向的、平滑的，就算 true。
  以下算 false：① 无理由换机位或视角跳变；② 抖动、震颤、画面像手持；
  ③ 景别在过程中失控漂移（设定写特写，人却越推越小变成全身，或构图跑掉）；
  ④ 三帧之间看不出连贯的运动轨迹，像三段不相干的画面。
  人物照分镜走动、朝镜头走近走远，导致其本人在画面里变大 / 变小 / 平移，不算机位问题。
  分镜时间表明确规定的镜间硬切、正反打、景别变化不属于本项的错误；
  只检查每镜内部运动是否符合各自设定，不要求跨切点保持同一构图。
- costume_ok：抽帧里人物的**服装形制、主色、腰带、鞋履、盔甲样式**要与首帧参考一致。
  只判服装与配饰，不判表情和动作。换装、变身在本次分镜里没写明就算 false。
- no_extra_props：画面里不得出现分镜设定和首帧参考都没有的道具或配饰——
  尤其人物手里拿的、身上戴的、桌面摆的。设定里没写、参考图里也没有，就算 false。
  必须禁止电脑、显示器、键盘、鼠标、手机、电线、电视、电源插排等现代电子设备，除非本镜设定明确要求出现。
- anatomy_ok：人与动物都必须结构完整：一个头、完整躯干，四肢与尾巴自然连接、关节连续；
  手部操作时检查手腕归属、手指数目和手与道具接触是否连续；不得把手、袖口和道具融成一团。
  被遮挡或运动模糊而看不清的细节不能据此确认正确，必须在 issues 中说明待复核。
  头部必须与颈部、躯干自然连接；禁止无头、多头、断肢、肢体漂浮、身体挂接、穿模或融合。
  没有人物或动物时按 true。
  局部特写允许身体在画框外：只拍手或指甲不等于断肢，不得为了结构完整要求补拍全身。
- no_text_or_watermark：除分镜原文明确要求展示且位于指定道具表面的剧情文字外，
  没有其他可读文字、字幕、水印、logo、台标；剧情文字不得变成字幕或叠字。招牌 / 门头上出现可辨认
  汉字也算 false。
- no_ghost_or_split：没有叠影 / 重影 / 双重曝光 / 画中画 / 分屏；同一角色没有同时
  出现两个。
- pose_ok：人物与动物必须处于符合动作的自然姿态；出现 T-pose、A-pose、站立绑定姿势、
  四肢僵直或像未动骨骼模型一样不自然，算 false。没有人物或动物时按 true。
- species_ok：幼龙等非人物种必须全程保持设定与参考图里的物种外形，包括头型、颈部长短、
  四肢、翅膀、尾巴与身体比例；不能变成蜥蜴、蛇、鸟或另一种生物。没有非人生物时按 true。

拿不准时按最保守判断；但没有确凿问题不要误报。"""

# 首帧静帧不判机位，但人数、身份、重复主体、结构、姿势、物种和道具必须提前卡住。
_IMAGE_KEYS = (
    "person_count_ok",
    "identity_ok",
    "no_text_or_watermark",
    "shot_size_ok",
    "no_extra_props",
    "anatomy_ok",
    "pose_ok",
    "species_ok",
    "no_ghost_or_split",
)

_QA_IMAGE_SYSTEM = """你是漫剧出片的画面质检员。

用户会给你一段分镜设定和一张首帧图（视频将从这一帧开始，画面里有几个人、都是谁以这张图为准）。

逐项判定并**只输出 JSON**：

{
  "person_count_ok": true,
  "identity_ok": true,
  "no_text_or_watermark": true,
  "shot_size_ok": true,
  "no_extra_props": true,
  "anatomy_ok": true,
  "pose_ok": true,
  "species_ok": true,
  "no_ghost_or_split": true,
  "issues": ["每条一句话，指出具体问题；没有问题就给空数组"]
}

判定口径：

- person_count_ok：画面里出现的人数与分镜设定一致。分镜若明确写出【背景群演】，
  这些声明的群演不算多余人，只核对主要角色数量与群演是否大体符合声明；未声明的
  背景人影 / 虚焦人形 / 剪影 / 成群路人仍算 false；设定里明确在场但没画出来的也算 false。
- identity_ok：画面里的人物与分镜设定的角色对得上（性别、年龄感、发型、服装颜色与
  款式一致），没有把人画成异性、画成别人，也没有同一角色出现两个。没给角色清单时按 true。
- no_text_or_watermark：除分镜原文明确要求展示且位于指定道具表面的剧情文字外，
  没有其他可读文字、字幕、水印、logo、商标图案；剧情文字不得变成字幕或叠字。招牌 / 门头 / 菜单 /
  卡片 / 立牌上的可辨认汉字，鞋帽服装上的品牌标志（如耐克勾形、三条纹）也算 false。
- shot_size_ok：画面的取景范围与分镜设定里写的景别一致（设定「中景」时人物不应全身
  入画、也不应缩成远景里的小人；设定没写景别时按 true）。只有明显不符才判 false。
- no_extra_props：画面不得出现分镜与参考图都没写明的道具或配饰；尤其禁止电脑、显示器、
  键盘、鼠标、手机、电线、电视、电源插排等现代电子设备，除非本镜明确要求。
- anatomy_ok：人物或动物必须结构完整：一个头、完整躯干，四肢 / 尾巴 / 翅膀自然连接，无断裂、
  漂浮、挂接、穿模或融合。没有人物或动物时按 true。
  局部特写允许身体在画框外，只拍手或指甲不是断肢，不要求补画脸或全身。
- pose_ok：不得出现 T-pose、A-pose、僵硬绑定姿势或不自然的四肢僵直。没有人物或动物时按 true。
- species_ok：幼龙等非人物种必须严格保持设定与参考图的物种外形、肢体数量与身体比例。
  没有非人生物时按 true。
- no_ghost_or_split：同一人物、动物或主要道具只能出现一个实体。画面里出现半透明副本、
  缩小的重复主体、叠影、重影、双重曝光或分屏，都算 false；即便副本很小也不能忽略。

拿不准时按最保守判断；但没有确凿问题不要误报。"""


# 质检问题 → 紧凑修正指令：喂回提示词时用固定短句，不把模型的长分析反复堆进提示词
# （用户反馈提示词越改越臃肿；同类问题反复出现时去重后只留一条）。
_ISSUE_DIRECTIVES = (
    ("证据主体", "只拍本镜证据主体和指定细节，禁止用人脸、掌心伤口或其他道具代替，局部特写不补拍全身"),
    ("道具实体尺度", "按本镜起止状态演出道具变化，锁定相对手指或盘子的实体尺度与数量，破损或拆开的物体不得复原"),
    ("逐字核对", "道具关键文字须与原文逐字一致且清晰可辨，不能用乱码、模糊字迹或新增字幕代替"),
    ("伤口必须", "伤口只保留在设定角色及身体部位，禁止复制到其他人的手上，也不得无原因消失"),
    ("画面人数", "画面人数必须与分镜设定完全一致：除设定角色外，背景严禁出现任何人影、虚焦人形、剪影或路人"),
    ("首帧参考不一致", "人物外观必须与首帧逐帧一致：脸型、发型、发色、服装、鞋帽、包袋与配饰一律不变"),
    ("机位", "严格执行本镜分镜规定的运镜类型、幅度与速度；固定镜头保持固定，运镜保持单向平滑，禁止擅自增加抖动、切机位或改变取景"),
    ("景别", "取景必须与设定景别一致：中景/近景时人物不要全身入画，也不要拉远成小远景"),
    ("可读文字", "除分镜原文明确要求的道具表面剧情文字外，严禁出现其他可读文字、字幕、水印、logo 或招牌汉字"),
    (
        "叠影",
        "一镜一帧只拍一个画面：严禁叠影、重影、分屏，或同一人物、动物出现两个实体"
        "（包括缩小副本和半透明副本）",
    ),
    ("静音", "对白必须由对应角色真的出声念出，音量清晰可闻，不许静音"),
    ("结构", "人物与动物必须结构完整：一个头、完整躯干，四肢 / 尾巴 / 翅膀自然连接，禁止断裂、漂浮、挂接或身体融合"),
    ("T-pose", "人物与动物必须保持自然动作姿态，禁止 T-pose、A-pose、四肢僵直或绑定姿势"),
    ("物种", "幼龙等非人生物必须全程保持参考图与设定中的物种外形、肢体数量和身体比例"),
    ("现代", "除非本镜明确要求，禁止电脑、显示器、键盘、鼠标、手机、电线、电视、电源插排等现代电子设备"),
    ("几乎静止", "本镜必须有连贯可见的动作或表演变化，禁止用近乎静止的静帧冒充视频"),
)


def compact_issues(issues, max_items: int = 2) -> list[str]:
    """把质检问题压成去重后的紧凑指令（认不出类别的短句保留前 40 字）。"""
    out: list[str] = []
    for text in issues or []:
        text = str(text).strip()
        if not text:
            continue
        matched = False
        for keyword, directive in _ISSUE_DIRECTIVES:
            if keyword in text:
                if directive not in out:
                    out.append(directive)
                matched = True
                break
        if matched:
            continue
        short = re.sub(r"\s+", " ", text).strip("；;，, 。")[:40]
        if short and short not in out:
            out.append(short)
    return out[:max_items]
@dataclass
class ClipQAResult:
    ok: bool
    issues: list[str] = field(default_factory=list)
    verdict: dict = field(default_factory=dict)


def _data_url(path: Path) -> str:
    raw = path.read_bytes()
    mime = storage.mime_of(path) or "image/jpeg"
    return f"data:{mime};base64,{base64.b64encode(raw).decode()}"


def _parse_verdict(text: str) -> dict | None:
    """从模型回复里取出判定 JSON。取不到返回 None（按无法判定处理）。"""
    raw = (text or "").strip()
    start, end = raw.find("{"), raw.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        data = json.loads(raw[start : end + 1])
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None


def _issues_of(verdict: dict) -> list[str]:
    """把判定里 false/缺失的项翻成中文问题清单，再附模型自己写的问题。"""
    issues = [_LABELS[k] for k in _KEYS if verdict.get(k) is not True]
    if not issues:
        return []
    for item in verdict.get("issues") or []:
        text = str(item).strip()
        if text and text not in issues:
            issues.append(text)
    return issues


def _is_low_motion(stats: dict) -> bool:
    """双路帧差都低时才判静帧，减少慢推近 / 对白小动作的误伤。"""
    full = stats.get("full") or {}
    center = stats.get("center") or {}
    try:
        return (
            int(full.get("samples") or 0) >= 4
            and int(center.get("samples") or 0) >= 4
            and float(full["avg"]) < 4.0
            and float(full["p75"]) < 2.5
            and float(center["avg"]) < 4.0
            and float(center["p75"]) < 4.0
        )
    except (KeyError, TypeError, ValueError):
        return False


def _frame_sample_plan(shots: list[dict], duration: float) -> tuple[tuple[float, ...], bool]:
    if not shots:
        return FRAME_FRACTIONS, True
    midpoints = []
    try:
        origin = float(shots[0].get("start_sec") or 0)
    except (TypeError, ValueError):
        return FRAME_FRACTIONS, False
    for shot in shots:
        try:
            start = float(shot["start_sec"]) - origin
            end = float(shot["end_sec"]) - origin
        except (KeyError, TypeError, ValueError):
            continue
        if 0 <= start < end <= duration + 0.05:
            midpoints.append(min((start + end) / (2 * duration), 0.999))
    complete = len(midpoints) == len(shots) and len(shots) <= 8
    if len(shots) == 1 or not midpoints:
        return FRAME_FRACTIONS, complete
    if len(midpoints) > 8:
        midpoints = [midpoints[round(i * (len(midpoints) - 1) / 7)] for i in range(8)]
    fractions = set(midpoints)
    for fraction in FRAME_FRACTIONS:
        if len(fractions) >= 3:
            break
        fractions.add(fraction)
    return tuple(sorted(fractions)), complete


def _content_checks(shots: list[dict]) -> dict[str, str]:
    checks = {}
    if re.search(r'手|握|抓|持|hand|grip', json.dumps(shots, ensure_ascii=False), re.IGNORECASE):
        checks['hand_object_contact_ok'] = '核对手腕归属、手指与道具接触、遮挡及交接顺序；可见融合或错手为false，模糊或抽帧未覆盖动作时填null，不得猜测通过'
    if any((shot.get(edge) or {}).get("props") for shot in shots for edge in ("start_state", "end_state")):
        checks["prop_continuity_ok"] = "道具数量、身份、归属和可确认的起止状态须符合分镜。错误交接、复制或明显回到已经结束的状态为false；抽帧无法确认时填null"
        checks["prop_state_ok"] = "核对道具实体尺度、外形和细节动作。用同一深度的手掌等已知参照比较尺度，不能仅凭特写中的占屏面积判断变大。没有尺度参照或抽帧不能判断细节动作时填null"
    if any(
        character.get("injury")
        for shot in shots for edge in ("start_state", "end_state")
        for character in (shot.get(edge) or {}).get("characters") or []
        if isinstance(character, dict)
    ):
        checks["injury_owner_ok"] = "伤口必须属于指定角色及身体部位，不得复制给另一角色或无因痊愈"
    if any(shot.get("evidence") for shot in shots):
        checks["evidence_visible_ok"] = "指定证据必须可见，不能用其他物件替代。证据面明确一直背向镜头或被遮挡为false；证据面可见但离散抽帧无法确认细微运动时填null"
    if any(
        (shot.get("evidence") or {}).get("required_text")
        and (shot.get("evidence") or {}).get("text_delivery") == "prop"
        for shot in shots
    ):
        checks["evidence_text_ok"] = "逐字核对道具上的关键原文，乱码、错字、模糊或未展示均不通过，不能仅因纸上有字就通过"
    if any(
        str(shot.get("camera_movement") or "").strip()
        and not str(shot["camera_movement"]).startswith("固定")
        for shot in shots
    ):
        checks["planned_motion_ok"] = "核对计划运镜是否实际发生，不能将人物自身移动当摄影机移动；抽帧不能证明时返回null，不猜测"
    return checks


def _review_content(verdict: dict, shots: list[dict]) -> list[str]:
    checks = _content_checks(shots)
    failed = [label for key, label in checks.items() if verdict.get(key) is False]
    verdict["content_review"] = (
        "failed" if failed else
        "unverified" if any(verdict.get(key) is not True for key in checks) else "passed"
    )
    return failed


async def _extract_frames(
    video_path: Path, out_dir: Path, *, fractions=FRAME_FRACTIONS,
    sampled_fractions: dict[Path, float] | None = None,
) -> list[Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    frames: list[Path] = []
    for index, fraction in enumerate(fractions):
        dest = out_dir / f"qa_{uuid.uuid4().hex[:10]}_{index}.jpg"
        ok = await run_in_threadpool(
            storage.grab_frame_at, video_path, dest, fraction=fraction
        )
        if ok:
            frames.append(dest)
            if sampled_fractions is not None:
                sampled_fractions[dest] = fraction
        else:
            dest.unlink(missing_ok=True)
    return frames


async def check_clip(
    *,
    client,
    model: str,
    video_path: Path,
    spec_text: str = "",
    ref_image_url: str = "",
    out_dir: Path,
    previous_frame_url: str = "",
    previous_spec_text: str = "",
    shots: list[dict] | None = None,
) -> ClipQAResult | None:
    """跑一遍画面质检。

    返回 `ClipQAResult` 表示判定有效（`ok` 决定放行还是重出）；
    返回 `None` 表示无法判定（探测 / 抽帧 / 调用失败），调用方应放行并记日志。
    """
    video_path = Path(video_path)
    # 演示模式（mock）下文本模型返回的是占位 JSON，不是这份判定结构 —— 不跳过
    # 的话每一项都会被判成不通过，演示流程直接就卡死了。
    if not getattr(client, "enabled", False):
        logger.info("画面质检跳过：当前渠道没打真实上游（演示模式）")
        return None

    info = await run_in_threadpool(storage.probe_media, video_path)
    if not info.get("duration_sec"):
        logger.warning("画面质检跳过：探测不到时长 %s", video_path)
        return None

    motion = await run_in_threadpool(storage.motion_stats, video_path)
    low_motion = _is_low_motion(motion)
    fractions, coverage_complete = _frame_sample_plan(shots or [], float(info["duration_sec"]))
    sampled_fractions: dict[Path, float] = {}
    if shots:
        frames = await _extract_frames(
            video_path, out_dir, fractions=fractions, sampled_fractions=sampled_fractions,
        )
    else:
        frames = await _extract_frames(video_path, out_dir)
    coverage_complete = coverage_complete and len(frames) == len(fractions)
    if len(frames) < 2:
        for frame in frames:
            frame.unlink(missing_ok=True)
        logger.warning("画面质检跳过：抽帧不足 %s", video_path)
        return None

    boundary_frames: list[Path] = []
    previous_frame = storage.local_path(previous_frame_url) if previous_frame_url else None
    pair_available = previous_frame is not None and previous_frame.is_file()
    if pair_available:
        opening = out_dir / f"qa_{uuid.uuid4().hex[:10]}_opening.jpg"
        try:
            ok = await run_in_threadpool(
                storage.grab_frame_at, video_path, opening, fraction=0.0
            )
            if ok:
                boundary_frames.append(opening)
            else:
                opening.unlink(missing_ok=True)
                pair_available = False
        except Exception as exc:  # noqa: BLE001
            opening.unlink(missing_ok=True)
            logger.warning("跨镜质检无法抽取开场：%s", exc)
            pair_available = False

    try:
        content: list[dict] = [
            {
                "type": "text",
                "text": (
                    f"{_QA_SYSTEM}\n\n【分镜设定】\n{spec_text.strip()[:4000] or '（未提供）'}"
                ),
            }
        ]
        checks = _content_checks(shots or [])
        if checks:
            content.append({
                "type": "text",
                "text": (
                    "【内容验收】在原JSON外增加以下判定项（true/false/null），"
                    "无法从抽帧确认时填null，不得虚报通过：\n"
                    + "\n".join(f"- {key}：{label}" for key, label in checks.items())
                    + "\n各镜证据契约："
                    + json.dumps([shot.get("evidence") or {} for shot in shots or []], ensure_ascii=False)
                ),
            })
        if low_motion:
            content.append({
                "type": "text",
                "text": (
                    "【低动态表演复核】像素变化较小不等于静帧。结合分镜动作与表演落点，"
                    "额外返回 performance_ok：有明确可见的细微表演且符合倾听、停顿、"
                    "眼神反应等要求时为 true；分镜要求的动作明显没有执行或只是冻结画面"
                    "时为 false；抽帧不足以确认时为 null，不要猜测。"
                    "不要要求克制表演凭空增加大动作。"
                ),
            })
        if pair_available:
            content.append({
                "type": "text",
                "text": (
                    "【跨镜质检】接下来两张图片依次是上一镜实际末帧、本镜实际首帧。"
                    "额外返回 boundary_continuity_ok（布尔）。只检查前后应保持的身份、"
                    "服装、伤势、持物手、道具归属与动作进度，不得无因重置或重复动作。"
                    "普通硬切/正反打允许改变景别、构图、画框左右和在场人数；"
                    "不要求两帧相同，不把合法反应镜当跳变。按明确的换场、时间跳跃"
                    "及起止状态判断，拿不准不要判失败。\n"
                    f"上一镜结束设定：{previous_spec_text[:2000]}"
                ),
            })
            content.extend([
                {"type": "image_url", "image_url": {"url": _data_url(previous_frame)}},
                {"type": "image_url", "image_url": {"url": _data_url(boundary_frames[0])}},
            ])
            content.append({"type": "text", "text": "【本镜内部质检】以下才是本镜参考首帧（如有）及按时间顺序排列的成片抽帧。"})
        if ref_image_url:
            content.append({
                "type": "text",
                "text": "【提交参考首帧】用于人物外观核对，不是成片抽帧，不参与时间顺序判断。",
            })
            content.append({"type": "image_url", "image_url": {"url": ref_image_url}})
        for index, frame in enumerate(frames):
            fraction = sampled_fractions.get(frame)
            if fraction is None and not shots and len(frames) == len(FRAME_FRACTIONS):
                fraction = FRAME_FRACTIONS[index]
            when = (
                f"{float(info['duration_sec']) * fraction:.2f}秒"
                if fraction is not None else "具体时间点未确认"
            )
            content.append({"type": "text", "text": f"【成片抽帧{index + 1}｜{when}】"})
            content.append({"type": "image_url", "image_url": {"url": _data_url(frame)}})
        result = await ark_chat(
            client,
            model=model,
            messages=[{"role": "user", "content": content}],
            temperature=0.1,
            json_mode=True,
            disable_thinking=True,
            timeout_sec=180,
        )
        verdict = _parse_verdict(result.text)
    except Exception as exc:  # noqa: BLE001 —— 质检失败不阻塞出片
        logger.warning("画面质检跳过：调用失败 %s（%s）", video_path, exc)
        return None
    finally:
        for frame in [*frames, *boundary_frames]:
            frame.unlink(missing_ok=True)

    if verdict is None or any(not isinstance(verdict.get(key), bool) for key in _KEYS):
        logger.warning("画面质检跳过：模型返回不是合法 JSON（%s）", video_path)
        return None

    issues = _issues_of(verdict)
    content_issues = _review_content(verdict, shots or [])
    if content_issues:
        issues.extend(content_issues)
        for item in verdict.get("issues") or []:
            text = str(item).strip()
            if text and text not in issues:
                issues.append(text)
    verdict["frame_coverage_review"] = "passed" if coverage_complete else "unverified"
    if pair_available:
        boundary_ok = verdict.get("boundary_continuity_ok")
        verdict["boundary_review"] = (
            "passed" if boundary_ok is True else "failed" if boundary_ok is False else "unverified"
        )
        if boundary_ok is False:
            issues.append("相邻镜连续性不符：持物、造型、伤势或动作进度无原因跳变")
            for item in verdict.get("issues") or []:
                text = str(item).strip()
                if text and text not in issues:
                    issues.append(text)
    elif previous_frame_url:
        verdict["boundary_review"] = "unverified"
    motion_ok = verdict.get("performance_ok") if low_motion else True
    if not isinstance(motion_ok, bool):
        motion_ok = None
    if motion_ok is False:
        issues.insert(0, _STATIC_CLIP_ISSUE)
    verdict["motion_ok"] = motion_ok
    verdict["motion_review"] = (
        "passed" if motion_ok is True else "failed" if motion_ok is False else "unverified"
    )
    verdict["motion"] = motion
    return ClipQAResult(ok=not issues, issues=issues, verdict=verdict)


async def check_image(
    *,
    client,
    model: str,
    image_path: Path,
    spec_text: str = "",
) -> ClipQAResult | None:
    """首帧静帧质检。返回语义同 check_clip：None＝无法判定（放行）。

    视频只是忠实地把首帧里那几个人动起来 —— 首帧多了人，重出多少次视频都补不回来
    （实测 2026-10-13：首帧 4 人 / 设定 3 人，视频三连重出全栽在这），所以首帧要在
    视频生成之前先过一遍人数 / 身份 / 文字。
    """
    image_path = Path(image_path)
    if not getattr(client, "enabled", False):
        logger.info("首帧质检跳过：当前渠道没打真实上游（演示模式）")
        return None
    if not image_path.exists():
        logger.warning("首帧质检跳过：文件不存在 %s", image_path)
        return None

    try:
        content: list[dict] = [
            {
                "type": "text",
                "text": (
                    f"{_QA_IMAGE_SYSTEM}\n\n【分镜设定】\n{spec_text.strip()[:4000] or '（未提供）'}"
                ),
            },
            {"type": "image_url", "image_url": {"url": _data_url(image_path)}},
        ]
        result = await ark_chat(
            client,
            model=model,
            messages=[{"role": "user", "content": content}],
            temperature=0.1,
            json_mode=True,
            disable_thinking=True,
            timeout_sec=180,
        )
        verdict = _parse_verdict(result.text)
    except Exception as exc:  # noqa: BLE001 —— 质检失败不阻塞出片
        logger.warning("首帧质检跳过：调用失败 %s（%s）", image_path, exc)
        return None

    if verdict is None or any(not isinstance(verdict.get(key), bool) for key in _IMAGE_KEYS):
        logger.warning("首帧质检跳过：模型返回不是合法 JSON（%s）", image_path)
        return None

    issues = [_LABELS[k] for k in _IMAGE_KEYS if verdict.get(k) is not True]
    if issues:
        for item in verdict.get("issues") or []:
            text = str(item).strip()
            if text and text not in issues:
                issues.append(text)
    return ClipQAResult(ok=not issues, issues=issues, verdict=verdict)
