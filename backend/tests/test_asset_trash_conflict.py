from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import assets
from app.models import Asset
from app.schemas import AssetBatchIds


@pytest.mark.asyncio
async def test_stale_trash_actions_only_change_eligible_assets(tmp_path, monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite://")
    factory = async_sessionmaker(engine, expire_on_commit=False)
    owner = SimpleNamespace(id="owner")
    monkeypatch.setattr(assets.storage, "local_path", lambda url: tmp_path / url)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Asset.__table__.create)
        async with factory() as session:
            for key, url, user in [
                ("restored", "restored.png", "owner"), ("trash", "alone.png", "owner"),
                ("copy", "shared.png", "owner"), ("keep", "shared.png", "other"),
            ]:
                (tmp_path / url).write_bytes(b"fixture")
                session.add(Asset(id=key, user_id=user, url=url, deleted_at=datetime.now(timezone.utc)))
            await session.commit()
        async with factory() as other_window:
            await assets.restore("restored", owner, other_window)
            await other_window.commit()
        async with factory() as session:
            with pytest.raises(HTTPException) as err:
                await assets.purge("restored", owner, session)
            assert err.value.status_code == 409
            result = await assets.batch_purge(AssetBatchIds(ids=["restored", "trash", "copy", "keep"]), owner, session)
            assert set(result["deleted_ids"]) == {"trash", "copy"}
            assert result["deleted"] == 2
            assert await session.get(Asset, "restored")
            assert await session.get(Asset, "keep")
            assert (tmp_path / "restored.png").is_file()
            assert (tmp_path / "shared.png").is_file()
            assert not (tmp_path / "alone.png").exists()
            body = AssetBatchIds(ids=["restored", "trash", "keep"])
            assert (await assets.batch_delete(body, owner, session))["deleted_ids"] == ["restored"]
            assert (await assets.batch_delete(body, owner, session))["deleted_ids"] == []
    finally:
        await engine.dispose()
