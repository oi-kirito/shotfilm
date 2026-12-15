"""衔接核验任务：comic.junction_verify。

出片完成后自动排队（handlers/comfyui.py、handlers/video.py 成片落库后调用
services.junction_verify.after_render），也给「整集补核验」用。只抽帧 + PIL 比对，
不调用任何模型、不产生费用。

payload：
- project_id
- clip_ids：要核验的片段（每个片段核验「它和上一片段」这一处边界）
- wait：{clip_id: 旧成片地址}——子任务结束时片段还没换上新成片，等它落库再比对
"""

from __future__ import annotations

from app.models import Project, ProjectClip
from app.services import junction_verify as jv
from app.services.tasks.context import TaskContext, TaskOutcome
from app.services.tasks.registry import register


@register
class ComicJunctionVerify:
    domain = "comic"
    task_type = jv.VERIFY_TASK_TYPE
    async_capable = False

    async def run(self, ctx: TaskContext) -> TaskOutcome:
        session = ctx.session
        project = await session.get(Project, str(ctx.param("project_id") or ""))
        if project is None or project.user_id != ctx.task.user_id:
            return TaskOutcome.done(result={"skipped": True}, stage="项目不存在，跳过衔接核验")
        state = dict(ctx.task.result or {})
        rounds = int(state.get("wait_rounds") or 0)
        waiting = []
        for clip_id, old_video in (ctx.param("wait") or {}).items():
            clip = await session.get(ProjectClip, str(clip_id))
            if not jv.landed(clip, old_video, rounds):
                waiting.append(clip_id)
        if waiting and rounds < jv.MAX_WAIT_ROUNDS:
            ctx.task.result = {**state, "wait_rounds": rounds + 1}
            return TaskOutcome.retry_later(jv.WAIT_ROUND_SEC, progress=5, stage="等片段成片落库后核验衔接")

        results: dict[str, dict] = {}
        clip_ids = [str(c) for c in (ctx.param("clip_ids") or []) if c]
        for clip_id in clip_ids:
            clip = await session.get(ProjectClip, clip_id)
            if clip is None or clip.project_id != project.id:
                continue
            verify = await jv.verify_boundary(session, project, clip)
            results[clip_id] = {"status": verify.get("status"), "message": verify.get("message", "")}
        return TaskOutcome.done(
            result={"project_id": project.id, "clip_ids": clip_ids, "results": results,
                    "wait_rounds": rounds, "waited_out": bool(waiting)},
            stage=jv.summary_stage(results),
        )

    async def poll(self, ctx: TaskContext) -> TaskOutcome:  # noqa: ARG002 —— 同步任务不轮询
        return TaskOutcome.fail("衔接核验任务不支持轮询")
