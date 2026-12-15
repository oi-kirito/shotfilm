"""项目案例包导入与导出。"""

from pathlib import Path

from fastapi import APIRouter, File, HTTPException, Query, UploadFile, status
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from app.api._ser import project_out
from app.deps import CurrentUser, SessionDep
from app.services.project_cases import (
    CasePackageError,
    copy_public_project_case,
    export_project_case,
    get_public_project_case,
    import_project_case,
    list_public_project_cases,
)

router = APIRouter(tags=["项目案例"])
_CASE_COPY_PROGRESS: dict[str, tuple[str, dict]] = {}


def _publish_case_copy_progress(
    progress_id: str | None,
    user_id: str,
    payload: dict,
) -> None:
    if not progress_id:
        return
    if progress_id not in _CASE_COPY_PROGRESS and len(_CASE_COPY_PROGRESS) >= 64:
        _CASE_COPY_PROGRESS.pop(next(iter(_CASE_COPY_PROGRESS)))
    _CASE_COPY_PROGRESS[progress_id] = (user_id, payload)


@router.get(
    "/project-cases/library/copy-progress/{progress_id}",
    summary="在线案例复制进度",
)
async def case_copy_progress(progress_id: str, user: CurrentUser) -> dict:
    entry = _CASE_COPY_PROGRESS.get(progress_id)
    if entry is None or entry[0] != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "复制进度不存在")
    return entry[1]


@router.get("/project-cases/library", summary="在线案例列表")
async def case_library(user: CurrentUser) -> dict:
    return {"items": await list_public_project_cases()}


@router.get("/project-cases/library/{case_id}", summary="在线案例预览")
async def case_detail(case_id: str, user: CurrentUser) -> dict:
    try:
        return await get_public_project_case(case_id)
    except LookupError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc


@router.post("/project-cases/library/{case_id}/copy", summary="复制在线案例")
async def copy_case(
    case_id: str,
    user: CurrentUser,
    session: SessionDep,
    progress_id: str | None = Query(default=None, max_length=96),
) -> dict:
    def publish(payload: dict) -> None:
        _publish_case_copy_progress(progress_id, user.id, payload)

    publish(
        {
            "stage": "preparing",
            "percent": 0,
            "downloaded_bytes": 0,
            "total_bytes": 0,
            "completed_files": 0,
            "total_files": 0,
            "message": "正在准备案例",
        }
    )
    try:
        project, counts = await copy_public_project_case(
            session,
            user,
            case_id,
            progress_callback=publish,
        )
    except LookupError as exc:
        publish(
            {
                "stage": "error",
                "percent": 0,
                "message": str(exc),
            }
        )
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc
    except CasePackageError as exc:
        publish(
            {
                "stage": "error",
                "percent": 0,
                "message": str(exc),
            }
        )
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    result = {
        "project": project_out(project),
        "counts": counts,
    }
    publish(
        {
            "stage": "done",
            "percent": 100,
            "message": "案例复制完成",
        }
    )
    return result


@router.get("/projects/{project_id}/case", summary="导出完整项目案例")
async def export_case(
    project_id: str,
    user: CurrentUser,
    session: SessionDep,
) -> FileResponse:
    try:
        output, filename, _counts = await export_project_case(
            session, user, project_id
        )
    except LookupError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc
    except CasePackageError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    return FileResponse(
        output,
        media_type="application/zip",
        filename=filename,
        background=BackgroundTask(_remove_temp_file, output),
    )


@router.post("/project-cases/import", summary="导入完整项目案例")
async def import_case(
    user: CurrentUser,
    session: SessionDep,
    file: UploadFile = File(...),
) -> dict:
    if not file.filename or Path(file.filename).suffix.lower() != ".zip":
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "请选择 .shotfilm-case.zip 案例包"
        )
    try:
        project, counts = await import_project_case(session, user, file.file)
    except CasePackageError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    finally:
        await file.close()
    return {
        "project": project_out(project),
        "counts": counts,
    }


def _remove_temp_file(path: Path) -> None:
    path.unlink(missing_ok=True)
