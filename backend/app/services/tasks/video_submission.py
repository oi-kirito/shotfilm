"""Record the submission boundary before sending a paid video creation request."""

from contextvars import ContextVar

import httpx
from sqlalchemy import update

from app.models import TaskRun
from app.services.ark.client import ArkError
from app.services.tasks.context import TaskContext

submission_context: ContextVar[TaskContext | None] = ContextVar("video_submission", default=None)
MARKER = "video_submission_pending"
UNCERTAIN = "视频提交结果待确认。请先到模型渠道核对任务记录，再决定是否重新生成。"


async def video_create_request(client, path, **kwargs):
    ctx = submission_context.get()
    if ctx is not None:
        task, session = ctx.task, ctx.session
        result = {**(task.result or {}), MARKER: task.id}
        reserved = await session.execute(
            update(TaskRun).where(
                TaskRun.id == task.id, TaskRun.worker_name == task.worker_name,
                TaskRun.attempts == task.attempts, TaskRun.status == "running",
                TaskRun.result[MARKER].as_string().is_(None),
            ).values(result=result).execution_options(synchronize_session=False)
        )
        if reserved.rowcount != 1:
            raise RuntimeError("任务已被接管或已提交")
        task.result = result
        await session.commit()
        ctx.video_submission_pending = True
    try:
        return await client.request("POST", path, retries=1, **kwargs)
    except ArkError as exc:
        # Explicit rejection or failure to establish a connection permits ordinary retry handling.
        if ctx is not None and (exc.status_code in (400, 401, 403, 404, 413, 415, 422, 429)
                                or isinstance(exc.__cause__, (httpx.ConnectError, httpx.ConnectTimeout))):
            ctx.video_submission_pending = False
            task.result = {k: v for k, v in (task.result or {}).items() if k != MARKER}
        raise
