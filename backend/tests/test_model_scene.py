"""模型选择必须认场景（本批 13 的回归守卫）。

起因：用户两次报「还是未生效」。真因是 `生成本集` / `重新出片` 一个任务横跨
文本 / 图像 / 视频三个场景，却只带了一个 `model_str`（= 页面上的视频模型）；
而 `resolve()` 按 provider + upstream 查、**不认场景**，于是视频模型被发到
chat / 图像接口 → 上游 404 InvalidEndpointOrModel。

这里守三条不变量：
1. `resolve()` 场景对不上时，不把那条模型交出去；
2. `_scene_models()` 把项目设置拆成三个场景；
3. `pick_model()` 按场景取，不被单个 `model_str` 污染。

用独立的内存数据库验证，不依赖本地演示数据。跑法：
    cd backend && ./.venv/Scripts/python.exe -m pytest tests/ -q
"""

import asyncio

from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.api.projects import _text_only_models, _video_only_models
from app.models.model_route import ModelEntry
from app.services import model_catalog as mc
from app.services.tasks.handlers._shared import pick_model

class FakeCtx:
    """`pick_model` 只用到 session 和 param，给个假的就够。"""

    def __init__(self, session, payload):
        self.session = session
        self.payload = payload

    def param(self, key, default=None):
        return self.payload.get(key, default)


async def _run(engine) -> None:
    models = {
        "text_generation": "text-test",
        "image_generation": "image-test",
        "video_generation": "video-test",
    }
    async with engine.begin() as conn:
        await conn.run_sync(ModelEntry.__table__.create)
    async with AsyncSession(engine) as s:
        s.add_all(
            ModelEntry(
                scene=scene,
                provider_key="ark",
                upstream_model=model,
                display_name=model,
                is_default=True,
            )
            for scene, model in models.items()
        )
        await s.flush()
        video = "ark:video-test"
        image = "ark:image-test"
        cfg = {"text_model": "ark:text-test", "image_model": image, "video_model": video}

        # 1. resolve() 认场景：视频模型问图像 / 文本场景，必须落到该场景的模型
        for scene in ("image_generation", "text_generation"):
            e = await mc.resolve(s, video, scene=scene)
            assert e is not None
            assert e.scene == scene, f"{video} 问 {scene} 却拿到 {e.scene} 的模型"
        # 场景对得上时仍然用它
        e = await mc.resolve(s, video, scene="video_generation")
        assert e is not None and e.model_str == video
        e = await mc.resolve(s, image, scene="image_generation")
        assert e is not None and e.model_str == image

        # 2. 任务 payload 只列**真正会调**的模型（用户：不调用就不要显示）
        assert _text_only_models(cfg) == {"text_generation": cfg["text_model"]}
        assert _video_only_models(cfg) == {"video_generation": cfg["video_model"]}
        # 页面显式选的视频模型优先于项目设置；空配置不留空键
        assert _video_only_models(cfg, "ark:override") == {"video_generation": "ark:override"}
        assert _text_only_models({}) == {} and _video_only_models({}) == {}
        m = {
            "text_generation": cfg["text_model"],
            "image_generation": cfg["image_model"],
            "video_generation": cfg["video_model"],
        }

        # 3. pick_model() 按场景取：关键 —— 图像场景不被 payload 里的 video_model 污染
        payload = {"models": m, "model_str": cfg["video_model"]}
        for scene, model_str in (
            ("image_generation", cfg["image_model"]),
            ("video_generation", cfg["video_model"]),
            ("text_generation", cfg["text_model"]),
        ):
            expected = await mc.resolve(s, model_str, scene=scene)
            e = await pick_model(FakeCtx(s, payload), scene)
            assert expected is not None and e.id == expected.id, e.upstream_model

        # 老口径：只涉及一个场景的任务仍只传 model_str，且场景对得上
        e = await pick_model(FakeCtx(s, {"model_str": image}), "image_generation")
        assert e.model_str == image
        # 什么都不给 → 回落到该场景默认，场景正确
        e = await pick_model(FakeCtx(s, {}), "image_generation")
        assert e is not None and e.scene == "image_generation"


def test_model_selection_is_scene_aware():
    async def run():
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        try:
            await _run(engine)
        finally:
            await engine.dispose()

    asyncio.run(run())
