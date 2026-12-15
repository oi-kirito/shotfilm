"""CMS 种子数据。

参考实现的发现页 / 风格库 / 提示词胶囊全是后端下发的，首次启动得有东西可看。
这里塞一批示例内容，封面图用本地 mock 生成（不依赖外网、不依赖版权素材）。
"""

import logging

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import CmsContent, CmsOutlet
from app.models.cms import KNOWN_OUTLETS, OUTLET_LABELS
from app.services import storage
from app.services.ark.mock import mock_image_bytes

logger = logging.getLogger(__name__)

_SEED_USER = "_seed"

# 提示词胶囊（对话页顶部）
PROMPTS: list[tuple[str, str]] = [
    ("✍️", "把这段小说改写成 3 分钟短剧分镜脚本"),
    ("🎬", "给这个场景写 6 个镜头的分镜，标注景别与运镜"),
    ("👤", "根据描述生成角色三视图，保持形象一致"),
    ("🌆", "生成一张赛博朋克城市夜景，霓虹雨夜，电影感"),
    ("🐉", "国漫风格的东方神兽，工笔重彩，金色描边"),
    ("📦", "把产品卖点整理成 5 条短视频口播稿"),
    ("🎞️", "写一段 15 秒竖屏广告的分镜与配乐建议"),
    ("🧑‍🎨", "把真人照片转成动漫风格头像"),
    ("🏯", "水墨风格的江南古镇清晨，留白构图"),
    ("🚀", "科幻飞船穿越星云，镜头缓慢推进，4K"),
    ("😺", "一只橘猫在窗台晒太阳，暖色调，浅景深"),
    ("🕵️", "民国侦探剧开场：雨夜电车，黑色电影打光"),
    ("🍜", "美食特写：拉面出锅瞬间，蒸汽与油花，慢动作"),
    ("🗺️", "把这段设定扩写成世界观背景与势力关系"),
    ("🎤", "把口播稿改成更口语化、更有节奏感的版本"),
]

# 风格库
STYLES: list[tuple[str, str, str]] = [
    ("guoman", "国漫", "国漫风格，干净线条，鲜明色彩，电影感构图"),
    ("realistic", "写实", "写实摄影风格，自然光，浅景深，高细节"),
    ("ink", "水墨", "中国水墨画风格，留白，墨色晕染，宣纸质感"),
    ("anime", "日系动画", "日系动画赛璐璐上色，通透背景，明亮色调"),
    ("3d", "3D 渲染", "3D 渲染，皮克斯风格，柔和全局光，材质细腻"),
    ("film", "胶片", "35mm 胶片质感，颗粒感，暖色调，复古"),
    ("cyberpunk", "赛博朋克", "赛博朋克，霓虹灯，雨夜，高对比冷色调"),
    ("pixel", "像素", "像素艺术，16bit，有限色板，清晰轮廓"),
    ("papercut", "剪纸", "剪纸拼贴风格，多层纸艺，柔和阴影"),
    ("clay", "黏土", "黏土定格动画质感，手工痕迹，暖光"),
    ("comic_us", "美漫", "美式漫画风格，粗黑描边，网点阴影，强动态"),
    ("vaporwave", "蒸汽波", "蒸汽波，粉紫渐变，网格地平线，复古未来"),
]

# 发现页（图片/视频）
DISCOVER: list[tuple[str, str, str]] = [
    ("雪山日出云海", "日照金山，云海翻涌，长焦压缩，暖金色调", "16:9"),
    ("深海发光水母", "深海中漂浮的发光水母群，蓝紫冷光，微距", "9:16"),
    ("未来都市天际线", "未来主义都市天际线，飞行器穿梭，黄昏", "16:9"),
    ("古风庭院落雪", "中式庭院落雪，红墙白雪，静谧，广角", "4:3"),
    ("沙漠中的旅人", "孤独旅人走在沙丘脊线上，逆光剪影，广角", "16:9"),
    ("机械蝴蝶", "蒸汽朋克机械蝴蝶，黄铜齿轮，浅景深特写", "1:1"),
    ("雨夜霓虹街道", "雨夜街道，霓虹倒影，行人撑伞，电影感", "9:16"),
    ("星空下的营地", "旷野星空，篝火营地，银河拱桥，长曝光", "16:9"),
]

VIDEO_DISCOVER: list[tuple[str, str, str]] = [
    ("镜头缓推穿越云层", "第一人称穿过云层，镜头缓慢推进，体积光", "16:9"),
    ("咖啡倒入杯中特写", "慢动作咖啡倒入杯中，奶泡漩涡，暖光", "9:16"),
    ("城市延时车流", "十字路口车流延时，光轨，夜幕降临", "16:9"),
    ("樱花飘落庭院", "樱花花瓣飘落，微风，日式庭院，浅景深", "16:9"),
    ("海浪拍打礁石", "无人机环绕海浪拍打礁石，慢动作水花", "9:16"),
    ("机械臂装配特写", "工业机械臂精密装配，冷光，微距，科技感", "16:9"),
]


def _placeholder(prompt: str, ratio: str) -> str | None:
    """生成一张本地占位封面，返回 /static 路径。失败返回 None。"""
    try:
        size = {"16:9": "1280x720", "9:16": "720x1280", "4:3": "1024x768", "1:1": "1024x1024"}.get(
            ratio, "1024x1024"
        )
        data = mock_image_bytes(prompt, size)
        _, url = storage.save_bytes(_SEED_USER, data, ext=".png", prefix="seed")
        return url
    except Exception:  # noqa: BLE001
        return None


async def seed(session: AsyncSession) -> None:
    """只补缺失的，不覆盖运营改过的内容。"""
    # 1) 内容位
    existing_outlets = {
        o.key for o in (await session.execute(select(CmsOutlet))).scalars().all()
    }
    for key in KNOWN_OUTLETS:
        if key not in existing_outlets:
            session.add(
                CmsOutlet(key=key, name=OUTLET_LABELS.get(key, key), enabled=True)
            )
    await session.flush()

    # 2) 每个内容位若为空，则灌一批示例
    counts = dict(
        (
            await session.execute(
                select(CmsContent.outlet_key, func.count(CmsContent.id)).group_by(
                    CmsContent.outlet_key
                )
            )
        ).all()
    )

    if not counts.get("recommend_prompts"):
        for i, (icon, text) in enumerate(PROMPTS):
            session.add(
                CmsContent(
                    outlet_key="recommend_prompts",
                    title=text,
                    prompt=text,
                    icon=icon,
                    sort_order=i * 10,
                    is_recommended=True,
                )
            )

    if not counts.get("image_style"):
        for i, (key, name, prompt) in enumerate(STYLES):
            session.add(
                CmsContent(
                    outlet_key="image_style",
                    title=name,
                    style_key=key,
                    prompt=prompt,
                    payload={"style_prompt": prompt},
                    sort_order=i * 10,
                )
            )

    if not counts.get("image_discover"):
        for i, (title, prompt, ratio) in enumerate(DISCOVER):
            session.add(
                CmsContent(
                    outlet_key="image_discover",
                    title=title,
                    prompt=prompt,
                    image_url=_placeholder(title, ratio),
                    payload={"ratio": ratio},
                    tags=[ratio],
                    sort_order=i * 10,
                )
            )

    if not counts.get("video_discover"):
        for i, (title, prompt, ratio) in enumerate(VIDEO_DISCOVER):
            session.add(
                CmsContent(
                    outlet_key="video_discover",
                    title=title,
                    prompt=prompt,
                    image_url=_placeholder(title, ratio),
                    payload={"ratio": ratio, "duration": 4},
                    tags=[ratio],
                    sort_order=i * 10,
                )
            )

    await session.flush()
    logger.info("CMS 种子数据就绪")
