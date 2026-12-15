"""Generation guards for story contracts and visible structural continuity."""

import json
import base64
import io
import secrets
import asyncio
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image, ImageDraw, ImageFont

from starlette.concurrency import run_in_threadpool

from app.services import storage
from app.services.ark.text import chat
from app.services.clip_qa import _data_url, _extract_frames, _frame_sample_plan, _parse_verdict

VIDEO_CHECKS = {
    'cast_ok': '人数、人物重复或无来源人物不符',
    'props_ok': '道具数量、明显尺度或归属不符',
    'start_ok': '开场姿态、持物或空间状态不符',
    'end_ok': '结束姿态、持物或空间状态不符',
    'action_ok': '剧情动作缺失、重复，或发生非计划切镜、换位、物体移动',
}
IMAGE_CHECKS = {key: VIDEO_CHECKS[key] for key in ('cast_ok', 'props_ok', 'start_ok')}


def assessment(verdict: dict | None, checks: dict) -> dict:
    verdict = verdict or {}
    failed = [label for key, label in checks.items() if verdict.get(key) is False]
    unknown = [label for key, label in checks.items() if type(verdict.get(key)) is not bool]
    status = 'failed' if failed else 'unverified' if unknown else 'passed'
    issues = failed or ([f'无法确认：{label}' for label in unknown] if unknown else [])
    if status != 'passed':
        notes = verdict.get('issues')
        issues = list(dict.fromkeys([*[str(x) for x in notes if x], *issues])) if isinstance(notes, list) else issues
    return {'status': status, 'issues': issues, 'verdict': verdict}


async def _judge(client, model, system, content) -> dict | None:
    try:
        result = await chat(client, model=model, messages=[
            {'role': 'system', 'content': system}, {'role': 'user', 'content': content},
        ], temperature=0.1, json_mode=True, disable_thinking=True, max_tokens=1400, timeout_sec=90)
        if (getattr(result, 'raw', None) or {}).get('mock'):
            return None
        return _parse_verdict(result.text)
    except Exception:
        # An unavailable reviewer must never authorize the next generation.
        return None


async def verify_image_input(client, model) -> bool:
    """Do not trust a text model's declared image capability without an image-only challenge."""
    code = ''.join(secrets.choice('23456789ABCDEFGHJKMNPQRSTUVWXYZ') for _ in range(6))
    image = Image.new('RGB', (400, 100), 'white')
    try:
        font = ImageFont.truetype('arial.ttf', 48)
    except OSError:
        font = ImageFont.load_default(size=48)
    ImageDraw.Draw(image).text((20, 15), code, fill='black', font=font)
    buffer = io.BytesIO()
    image.save(buffer, format='PNG')
    verdict = await _judge(client, model,
        'Read the six-character code visible in the supplied image. Return JSON '
        '{"visible_code":"the code"}. If you cannot see the image, use null. Do not guess.',
        [{'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()}}])
    return (verdict or {}).get('visible_code') == code


async def review_storyboard(client, model, clips, previous_end=None) -> dict:
    if len(clips) > 1:
        limit = asyncio.Semaphore(4)
        async def check(index, clip):
            prior = previous_end if index == 0 else (clips[index - 1].get('shots') or [{}])[-1].get('end_state')
            async with limit:
                return await review_storyboard(client, model, [clip], prior)
        reviews = await asyncio.gather(*(check(i, clip) for i, clip in enumerate(clips)))
        status = 'failed' if any(r['status'] == 'failed' for r in reviews) else (
            'unverified' if any(r['status'] == 'unverified' for r in reviews) else 'passed')
        return {'status': status, 'issues': list(dict.fromkeys(issue for r in reviews for issue in r['issues'])),
                'clip_reviews': reviews}
    verdict = await _judge(client, model,
        '审查分镜的动作和物理状态是否自洽，不创作或改写故事。只报明确冲突：同镜的开场构图、'
        'start_state、表演首步不能互相矛盾；结束状态必须由本镜动作产生；同场上下镜持物、'
        '坐站、伤势、车辆等状态必须接续。切景别不代表重新抓腕、再次交还、起身或车辆重新驶入。'
        '有明确依据的换场/时间跳跃允许改变状态。画外角色不消失，道具未入画不代表改变归属。'
        '只审当前片段与previous_end，不推测未提供的后续镜头。必须逐字核实字段再判断，不能把end_state误当start_state。'
        '空手只表示不持道具，不代表不能碰触人体；动作中新增接触允许，但开场已抓腕需有上镜依据。'
        'left_hand/right_hand是手与道具的控制关系，不是独占所有权。多只手可共同控制同一件物品，'
        '这不代表多件副本或矛盾；托、捧、反扣、扣住上沿均可建立持物关系，无需额外写“抓取”。'
        'owner是道具归属，其他人抓住道具不强制改变owner。必须看到动作本身无法产生结束状态才报错。'
        '道具在画外驶来与尚未入画不矛盾。人物站位名称不含坐站时不要据此猜测姿态。'
        '返回JSON {"valid":true/false/null,"issues":["片段号、冲突字段和具体原因"]}。'
        'issues只列真实矛盾；衔接正确、动作可以产生结束状态等正常说明一律不要列出，正常时issues为空数组。'
        '不能判断时valid为null；不要以低清细节、审美或机位偏好制造冲突。',
        json.dumps({'previous_end': previous_end, 'clips': clips}, ensure_ascii=False))
    valid = (verdict or {}).get('valid')
    notes = (verdict or {}).get('issues')
    if isinstance(notes, list) and notes:
        confirmed = await _judge(client, model,
            '复核一份可能误报的分镜检查。仅依据原始分镜判断所列冲突是否真实存在。'
            '开场坐着随后起身、动作明确产生结束状态均是正常接续；缺省描述不是状态改变。'
            '不要照抄检查意见或输出推理过程。没有真实矛盾返回'
            '{"valid":true,"issues":[]}；确有矛盾返回'
            '{"valid":false,"issues":["冲突字段及原文依据"]}；无法判断valid为null。',
            json.dumps({'previous_end': previous_end, 'clips': clips,
                        'suspected_issues': notes}, ensure_ascii=False))
        if isinstance(confirmed, dict):
            verdict = confirmed
            valid, notes = confirmed.get('valid'), confirmed.get('issues')
    if not isinstance(notes, list):
        return {'status': 'unverified', 'issues': ['分镜核验响应缺少有效问题清单'], 'verdict': verdict or {}}
    issues = [str(x) for x in notes if x]
    if valid is True and not issues:
        return {'status': 'passed', 'issues': [], 'verdict': verdict}
    return {'status': 'failed' if valid is False or issues else 'unverified',
            'issues': issues or ['分镜动作与起止状态未能完成核验'], 'verdict': verdict or {}}


async def review_media(*, client, model, path: Path, shots: list[dict], spec_text: str,
                       out_dir: Path, image=False, reference_url='', previous_url='') -> dict:
    checks = IMAGE_CHECKS if image else VIDEO_CHECKS
    content = [{'type': 'text', 'text': json.dumps({
        'shots': shots, 'specification': spec_text,
        'checks': {key: 'true/false/null: ' + label for key, label in checks.items()},
    }, ensure_ascii=False)}]
    for label, url in [('预期首帧，仅用于核对', reference_url), ('上一镜实际末帧，允许计划内切镜', previous_url)]:
        if url:
            url = await run_in_threadpool(storage.inline_image, url)
            content.extend([{'type': 'text', 'text': label}, {'type': 'image_url', 'image_url': {'url': url}}])
    out_dir.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix='structure_', dir=out_dir) as temporary:
        actual = []
        complete = True
        if image:
            frames, fractions, duration = [Path(path)], [0.0], 0.0
        else:
            info = await run_in_threadpool(storage.probe_media, Path(path))
            duration = float(info.get('duration_sec') or 0)
            if not duration:
                return assessment(None, checks)
            planned, complete = _frame_sample_plan(shots, duration)
            fractions = sorted(set([0.0, *planned, 0.999]))
            frames = await _extract_frames(Path(path), Path(temporary), fractions=fractions)
            complete = complete and len(frames) == len(fractions)
            if not complete:
                return {'status': 'unverified', 'issues': ['抽帧未覆盖计划镜头，不能授权下游接戏'], 'verdict': {}}
        for index, frame in enumerate(frames):
            actual.extend([
                {'type': 'text', 'text': f'待核验实际画面，{duration * fractions[index]:.2f}秒'},
                {'type': 'image_url', 'image_url': {'url': _data_url(frame)}},
            ])
        # Observe without the story first; otherwise a reviewer can simply repeat
        # the intended cast and miss an extra foreground body or duplicate prop.
        observed = await _judge(client, model,
            '只描述给定实际画面，不推测剧情或人物姓名。返回JSON {"frames":[{"people":'
            '["每个实体的画面位置、可见部位、衣着"],"props":["主要道具的位置与持有者"]}]}。'
            '按图片顺序逐张记录，人数不确定可用null；局部肩背也是一个实体。'
            '同一画面里前景肩背与背景全身各记一次；清楚的玻璃镜像注明镜像，不计作额外真人。', actual)
        observations = (observed or {}).get('frames')
        if not isinstance(observations, list) or len(observations) != len(frames):
            return {'status': 'unverified', 'issues': ['未能逐帧读取实际人物与道具，不能授权下游接戏'], 'verdict': observed or {}}
        content.extend([{'type': 'text', 'text': '独立画面观察（必须与原图复核）：' + json.dumps(observed, ensure_ascii=False)}, *actual])
        verdict = await _judge(client, model,
            '你是生成链路的基础结构核验员。逐帧对照分镜和起止状态，返回所列check字段及issues的JSON。'
            '所有check字段都放在JSON根对象，不要嵌套checks对象。'
            '只核验必须可见的剧情事实：人数和重复主体、单一物品/车辆、归属、坐站、停驶、唯一一次动作、'
            '是否出现计划外切镜或位置跳变。前景肩膀与背景同一人同时出现也算复制。'
            '镜头改变允许取景改变，不允许道具提前交还、车已停又重新驶入或重复交接。'
            '分别检查实际首帧和末帧，逐项核实分镜明确要求的坐、站、离开座位、持物人和车辆是否已入画。'
            '其他动作完成不抵消边界错误。人物仍坐在椅面上与明确要求站在椅前不同，车仍在远处可见与明确要求尚未入画不同。'
            '如独立观察与分镜明确冲突，须复看对应边界画面并指出具体差异，不能给所有字段true。'
            '图像任务只审开场，不要求提前出现结束动作。画外人物或道具不要求补进画面。'
            '空手靠近道具不等于持有或重新交接；必须看清实际抓握、控制权变化才判归属错误。'
            '同一持有人增加另一只手辅助托物、收手尚在进行等轻微手位差异属于细节，不阻断基础结构；'
            '但交到错误人物手中、物品复制或重复交接仍必须判错。'
            '按构图应在画外的道具无需看见，不能因此把props_ok设为null。'
            '低分辨率手指、纹理和轻微模糊不作为失败；本次不验指纹、手指精度、口型或音色。'
            '明确错误填false，基本事实可确认且无冲突填true，必须可见的数量/归属无法判定填null。'
            'issues只写具体事实，不猜测、不报告审美问题。', content)
    return {**assessment(verdict, checks), 'observations': observations}
