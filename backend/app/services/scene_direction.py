"""Shared scene geography and shot coverage, independent of provider rendering."""

import json
import re


DIRECTION_KEYS = (
    "scene_id", "coverage", "subject", "camera_side", "gaze_direction",
    "foreground_character", "shoulder", "foreground_side",
)
COVERAGE = {"establishing", "two_shot", "ots", "single", "reaction", "insert"}
GAZE = {"left", "right", "up", "down", "none"}

PLAN_SYSTEM = """你是短剧分镜导演。先通读整集，再输出轻量机位方案，不写完整逐镜提示词。
只输出 JSON：
{"scenes":[{"scene_id":"S1","scene_name":"资产场景名",
"layout":"人物物理位置、距离与场景锚点，不把画框左右当物理位置",
"axis":"对话/动作轴线与摄影机允许的一侧，以场景锚点命名",
"lighting":"来自设定的光源及方向，没有依据不新增光源",
"eyelines":{"角色名":"left或right或up或down或none"}}],
"shots":[{"clip_index":1,"shot_index":1,"scene_id":"S1",
"coverage":"establishing或two_shot或ots或single或reaction或insert",
"subject":"主拍角色或道具资产名，无单一主体时空字符串",
"camera_side":"A或neutral","gaze_direction":"left或right或up或down或none",
"foreground_character":"仅ots填写前景角色资产名，其余空字符串",
"shoulder":"仅ots填写left或right，指前景角色自身左肩/右肩",
"foreground_side":"仅ots填写left或right，指肩膀在画框哪侧",
"cut_reason":"为什么在此切镜，承接哪次行动/台词/听者反应"}]}
硬规则：
1. 每个输入分镜严格对应一个 shots 项，顺序、数量和时长不变，不增删剧情、台词、人物或道具。
2. 同一场连续戏共享同一 scene_id、空间布局、光线和轴线；原文明确换场/时间跳跃才新建场次。
空间布局须分开写座位/站位与身体朝向：前后串列不等于面对面，画框左右不等于物理左右。按原文确定身体朝向，不能因正反打而改变它。axis须选定有场景锚点的一侧，不写‘左侧或右侧任选’；未说明的信息保留未定，不自行补造。
layout只写固定空间关系，不写后续剧情、将要入场的人车、未来动作或对白；这些只属于实际发生的对应镜头，不能作为整场共用背景。
3. 所有有方向的机位在轴线同侧A；neutral仅用于轴线上的中性镜头。
   eyelines记录对话轴线的基准方向，不是角色整场必须盯住的方向。
   gaze_direction记录本镜实际注意方向：看手/看道具可down，看气窗可up，
   单人镜头因转头看墙、看门或第三人可改变注意方向，不等于摄影机越轴。
   过肩对话的水平视线须与主体的eyelines一致；机位侧别仍保持A或neutral。
4. 先交代关系，再按戏剧职责选择双人关系镜、过肩正反打、干净单人近景、听者反应、道具特写。
   insert 仅用于原文要求观众辨认的具体可见细节。仅推过或递出道具的动作，使用能交代动作和人物关系的构图。
   不强制每场过肩，不机械轮换景别，不把画外说话人强塞进画面。
5. ots必须指定拍谁、从谁的哪侧肩后拍、肩膀位于画框哪侧、主体视线；前景只露虚焦肩背局部，
   不得遮住主体眼口。正反打视线相对，不能两个人都看镜头。insert无需人物视线，写none。
6. 原文明确的构图/运镜优先。动作承接与听者反应只在原文允许范围安排，不为凑镜头改写剧情。
   cut_reason同时交代运镜动机：需要跟随哪次动作、揭示哪条信息或强调哪个关系转折；
   不需要运动时可保持固定。整场按关系建立、证据、反应、转折安排覆盖，不逐句机械推近，
   也不为追求稳定把所有镜头锁死。insert应让关键物及变化可辨认，不以人物中景代替。
7. 输入含已锁定镜头时，方案必须尊重其现有构图与状态，不能重新设计它们。
8. direction_contract列出允许的名称与枚举。eyelines是对象，不是数组；
   键只能是character_names里的完整原名，值只能是一个gaze_values枚举，不要写方向说明。
   不要把狱卒、差役等未建资产的角色或角色别称加入视线表、主体或过肩前景。
   原文的画外人物仍保留为画外，不因规划机位而删改剧情或新增入画人物。
9. 交付前逐镜核对：ots/single/reaction的subject必须非空，且必须登记在对应scene_id的
   scenes[].eyelines中；ots的foreground_character也必须登记，不能只登记主角和主要对手。
   如果原文只是隔壁传声或画外台词，优先保留原画面拍听者反应，不擅自切成传声者近景。
10. coverage只描述构图覆盖，不描述剧情类别。action、dialogue、closeup均不是合法值。
    动作戏也必须按实际构图选择single、two_shot等合法覆盖，动作和运镜写在切镜理由中。
"""


def normalize_gaze_labels(plan) -> None:
    """Normalize equivalent labels only; never infer or reverse a gaze."""
    if not isinstance(plan, dict):
        return
    aliases = {"左": "left", "右": "right", "上": "up", "下": "down", "无": "none"}

    def normalize(value):
        if not isinstance(value, str):
            return value
        label = value.strip().lower()
        return aliases.get(label, label)

    for scene in plan.get("scenes", []) if isinstance(plan.get("scenes"), list) else []:
        if isinstance(scene, dict) and isinstance(scene.get("eyelines"), dict):
            scene["eyelines"] = {
                name: normalize(gaze) for name, gaze in scene["eyelines"].items()
            }
    for shot in plan.get("shots", []) if isinstance(plan.get("shots"), list) else []:
        if isinstance(shot, dict) and "gaze_direction" in shot:
            shot["gaze_direction"] = normalize(shot["gaze_direction"])


def normalize_group_subjects(plan, names: set[str]) -> None:
    """A relationship shot has no single subject; retain unknown names for validation."""
    import re

    if not isinstance(plan, dict) or not isinstance(plan.get("shots"), list):
        return
    for shot in plan["shots"]:
        if not isinstance(shot, dict) or shot.get("coverage") != "two_shot":
            continue
        subject = shot.get("subject")
        if not isinstance(subject, str) or subject in names:
            continue
        parts = [name.strip() for name in re.split(r"[、，,&]|\s+and\s+", subject) if name.strip()]
        if len(parts) > 1 and all(name in names for name in parts):
            shot["subject"] = ""


def validate_plan(plan: dict, expected: set[tuple[int, int]], names: set[str]) -> None:
    if not isinstance(plan, dict):
        raise ValueError("机位方案不是对象")
    scenes = plan.get("scenes")
    shots = plan.get("shots")
    if not isinstance(scenes, list) or not isinstance(shots, list):
        raise ValueError("机位方案缺少场景或镜头")
    if len(shots) != len(expected):
        raise ValueError(f"机位方案镜头缺失或多出：应有{len(expected)}镜，实际{len(shots)}镜")
    by_scene = {}
    for scene in scenes:
        if not isinstance(scene, dict) or any(
            not isinstance(scene.get(key), str) or not scene[key].strip()
            for key in ("scene_id", "scene_name", "layout", "axis", "lighting")
        ):
            raise ValueError("场景空间、轴线或光线不完整")
        scene_id = scene["scene_id"]
        if scene_id in by_scene or scene["scene_name"] not in names:
            raise ValueError("场次重复或使用未知场景")
        eyelines = scene.get("eyelines")
        if not isinstance(eyelines, dict):
            raise ValueError(
                f"场景视线表无效：场次{scene_id}（{scene['scene_name']}）"
                f"eyelines应为角色名到方向的对象，实际为{type(eyelines).__name__}"
            )
        for name, gaze in eyelines.items():
            if name not in names:
                raise ValueError(
                    f"场景视线表无效：场次{scene_id}包含未知资产角色名{name!r}，"
                    "须使用direction_contract.character_names中的完整原名"
                )
            if not isinstance(gaze, str) or gaze not in GAZE:
                raise ValueError(
                    f"场景视线表无效：场次{scene_id}角色{name}的方向为{gaze!r}，"
                    "仅允许left/right/up/down/none单个值"
                )
        by_scene[scene_id] = scene
    found = []
    for shot in shots:
        if not isinstance(shot, dict) or any(
            not isinstance(shot.get(key), str) for key in (*DIRECTION_KEYS, "cut_reason")
        ):
            raise ValueError("镜头机位字段不完整")
        key = (shot.get("clip_index"), shot.get("shot_index"))
        if any(type(value) is not int for value in key) or key not in expected:
            raise ValueError("机位方案包含未知镜头")
        found.append(key)
        scene = by_scene.get(shot["scene_id"])
        context = f"分镜{key[0]}镜头{key[1]}（场次{shot['scene_id']}）"
        if scene is None:
            raise ValueError(f"{context}引用未知场次；允许场次为{sorted(by_scene)}")
        if shot["coverage"] not in COVERAGE:
            raise ValueError(
                f"{context}覆盖类型coverage={shot['coverage']!r}无效；"
                f"仅允许{','.join(sorted(COVERAGE))}。"
                "coverage描述构图，不是动作/对白类别；按实际构图选择，不改剧情或动作"
            )
        if not shot["cut_reason"].strip():
            raise ValueError(f"{context}切镜理由cut_reason为空，须说明原文行动或反应的承接")
        if shot["camera_side"] not in ("A", "neutral"):
            raise ValueError("机位越过已锁定轴线")
        subject = shot["subject"]
        gaze = shot["gaze_direction"]
        if subject and subject not in names:
            raise ValueError(
                f"{context}镜头使用未知主体{subject!r}；允许的完整资产名为{sorted(names)}。"
                "subject只能填写一个完整资产名，不能填写角色组合、身体部位或动作描述；"
                "双人关系镜或无单一主体的环境镜填空字符串，局部特写使用所属角色或道具的资产名"
            )
        if gaze not in GAZE or (
            shot["coverage"] == "ots"
            and gaze in ("left", "right")
            and scene["eyelines"].get(subject) in ("left", "right")
            and gaze != scene["eyelines"][subject]
        ):
            raise ValueError(
                f"分镜{key[0]}镜头{key[1]}（场次{shot['scene_id']}，主体{subject or '场景关系'}）"
                f"镜头视线与场景轴线方案不符：实际{gaze}，"
                f"场景约定{scene['eyelines'].get(subject, '无主体约定')}；"
                "视线枚举仅允许left/right/up/down/none"
            )
        if shot["coverage"] == "insert" and gaze != "none":
            raise ValueError("插入特写不能携带人物视线")
        if shot["coverage"] in ("ots", "single", "reaction"):
            context = f"分镜{key[0]}镜头{key[1]}（场次{shot['scene_id']}，主体{subject or '未填写'}）"
            if not subject:
                raise ValueError(f"{context}人物镜头主体为空，须填写原文入画角色的完整资产名")
            if subject not in scene["eyelines"]:
                raise ValueError(
                    f"{context}场景视线表eyelines缺少角色{subject!r}；"
                    f"请在场次{shot['scene_id']}的eyelines中登记该入画角色的合法方向。"
                    "若原文角色仅为画外传声，应保留画外声并改拍原文允许的听者反应，不新增入画人物"
                )
        foreground = shot["foreground_character"]
        if shot["coverage"] == "ots":
            if (
                foreground not in scene["eyelines"] or foreground == subject
                or shot["shoulder"] not in ("left", "right")
                or shot["foreground_side"] not in ("left", "right")
            ):
                raise ValueError("过肩镜头缺少有效前景、肩侧或画框侧别")
            other_gaze = scene["eyelines"][foreground]
            if gaze == "none" or other_gaze == "none" or (
                gaze in ("left", "right") and other_gaze == gaze
            ):
                raise ValueError("过肩对话双方视线必须相对")
        elif foreground or shot["shoulder"] or shot["foreground_side"]:
            raise ValueError("非过肩镜头不能携带过肩前景")
    if len(found) != len(set(found)) or set(found) != expected:
        raise ValueError("机位方案镜头缺失或重复")
    if found != sorted(found):
        raise ValueError("机位方案镜头顺序不符")


def preserve_locked_scene_settings(plan: dict, locked_directions: list[dict]) -> None:
    """Use the saved scene wording for scenes with locked shots."""
    locked_by_scene: dict[str, dict] = {}
    for direction in locked_directions:
        scene_id = direction.get("scene_id")
        if not isinstance(scene_id, str):
            continue
        settings = locked_by_scene.setdefault(scene_id, {})
        for field in ("layout", "axis", "lighting"):
            saved = direction.get(f"scene_{field}")
            if isinstance(saved, str):
                if field in settings and settings[field] != saved:
                    raise ValueError(f"场次 {scene_id} 的已锁定镜头使用了不同的{field}设定")
                settings[field] = saved

    for scene in plan.get("scenes") or []:
        if isinstance(scene, dict) and isinstance(scene.get("scene_id"), str):
            scene.update(locked_by_scene.get(scene["scene_id"], {}))


def clip_directions(plan: dict, clip_index: int) -> list[dict]:
    scenes = {scene["scene_id"]: scene for scene in plan["scenes"]}
    return [
        {
            **shot,
            "scene_layout": scenes[shot["scene_id"]]["layout"],
            "scene_axis": scenes[shot["scene_id"]]["axis"],
            "scene_lighting": scenes[shot["scene_id"]]["lighting"],
        }
        for shot in plan["shots"] if shot["clip_index"] == clip_index
    ]


def bind_directions(shots: list[dict], expected: list[dict]) -> None:
    if not expected:
        return
    if len(shots) != len(expected):
        raise ValueError("镜头数量与机位方案不符")
    for shot, planned in zip(shots, expected):
        actual = shot.get("direction")
        if not isinstance(actual, dict) or any(
            actual.get(key) != planned[key] for key in DIRECTION_KEYS
        ) or any(
            key in actual and actual[key] != planned[key]
            for key in ("scene_layout", "scene_axis", "scene_lighting")
        ):
            raise ValueError("镜头方向与共享机位方案不符")
        if planned["coverage"] in ("ots", "single", "reaction"):
            visible = {
                item.get("character_name") for item in shot.get("character_states", [])
                if isinstance(item, dict)
            }
            required = {planned["subject"]}
            if planned["foreground_character"]:
                required.add(planned["foreground_character"])
            if not required <= visible:
                raise ValueError("主体或过肩前景未声明入画")
        shot["direction"] = dict(planned)


def direction_context(plan: dict, clip_indices: list[int]) -> str:
    all_shots = [
        shot
        for index in dict.fromkeys(shot["clip_index"] for shot in plan["shots"])
        for shot in clip_directions(plan, index)
    ]
    selected = [shot for shot in all_shots if shot["clip_index"] in clip_indices]
    neighbors = [
        shot for index, shot in enumerate(all_shots)
        if shot["clip_index"] not in clip_indices and any(
            0 <= adjacent < len(all_shots)
            and all_shots[adjacent]["clip_index"] in clip_indices
            for adjacent in (index - 1, index + 1)
        )
    ]
    return (
        "\n\n## 已锁定的整场机位方案\n"
        "以下方案已通读整集；逐镜direction必须照抄其方向字段，构图/站位/表演不得与之冲突。"
        "切机位只改变观察角度，不改变人物的物理位置、持物手与动作完成度。"
        "同时考虑前后镜的切镜理由，不新增台词或剧情。\n"
        + json.dumps(
            {"本次镜头": selected, "相邻镜头仅供承接不输出": neighbors},
            ensure_ascii=False,
        )
    )


def direction_text(shot: dict, *, include_cut_reason: bool = True, current_shot_only: bool = False) -> str:
    value = shot.get("direction")
    if not isinstance(value, dict):
        return ""
    sides = {"left": "左", "right": "右", "up": "上", "down": "下", "none": "无"}
    layout = value['scene_layout']
    if current_shot_only:
        # Older plans mixed later entrances into shared geography. Keep static anchors.
        layout = '；'.join(part for part in re.split(r'[。；;，,\n]', layout)
                          if part.strip() and not re.search(r'将在|将从|将于|将要|稍后|随后|结尾|后续|未来|最后', part))
    # A populated shot description owns the visible space and lighting. Shared
    # plans can contain already-planned entrances even without future tense.
    shot_has_scene = current_shot_only and bool(str(shot.get('scene_description') or '').strip())
    parts = [f"机位侧别：{value['camera_side']}"] if shot_has_scene else [
        f"场次{value['scene_id']}；空间：{layout}",
        f"轴线：{value['scene_axis']}；机位侧别：{value['camera_side']}",
        f"同场光线：{value['scene_lighting']}",
    ]
    parts.append(
        f"镜头覆盖：{value['coverage']}；主体：{value['subject'] or '场景关系'}",
    )
    gaze = value["gaze_direction"]
    if gaze != "none":
        parts.append(f"{value['subject']}视线向画面{sides[gaze]}侧")
    if value["coverage"] == "ots":
        parts.append(
            f"从{value['foreground_character']}的{sides[value['shoulder']]}肩后拍"
            f"{value['subject']}；肩背局部位于画面{sides[value['foreground_side']]}侧前景，"
            "虚焦且不遮住主体眼口；不得补成前景人物全脸或全身"
        )
    if include_cut_reason:
        parts.append("切镜理由：" + value["cut_reason"])
    return "。".join(parts)
