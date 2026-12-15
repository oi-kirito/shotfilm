from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.comfyui import claim_job
from app.models import ComfyInstance, ComfyJob
from app.models.base import Base
from app.schemas import ComfyAgentClaimIn


@pytest.mark.asyncio
async def test_claim_reclaims_running_job_after_desktop_restart() -> None:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    async with session_factory() as session:
        instance = ComfyInstance(
            id="comfy-1",
            user_id="user-1",
            name="本机 ComfyUI",
            scope="local",
            base_url="http://127.0.0.1:8188",
        )
        job = ComfyJob(
            id="job-1",
            user_id="user-1",
            task_id="task-1",
            instance_id=instance.id,
            status="running",
            prompt_json={"1": {"inputs": {"text": "旧任务"}}},
            claimed_by="desktop-old",
            lease_expires_at=datetime.now(timezone.utc) - timedelta(seconds=1),
        )
        session.add_all([instance, job])
        await session.commit()

        result = await claim_job(
            ComfyAgentClaimIn(agent_id="desktop-new", instance_ids=[instance.id]),
            SimpleNamespace(id="user-1"),
            session,
        )

        assert result["job"]["id"] == "job-1"
        assert job.claimed_by == "desktop-new"
        assert job.status == "running"
        assert job.lease_expires_at > datetime.now(timezone.utc)

    await engine.dispose()
