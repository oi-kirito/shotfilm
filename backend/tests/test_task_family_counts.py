"""任务记录计数排除子任务（和前端 lib/taskFamily.ts 的 foldChildTasks 同一口径）。"""

from app.api.tasks import family_status_counts


def test_child_tasks_are_not_counted_when_parent_exists():
    rows = [
        # 单镜出片（父）→ render_episode（payload.render_parent_id）→ ComfyUI 生成（父的 result.comfy_child_task_id）
        ("frag", "failed", None, None),
        ("ep", "failed", "frag", "comfy"),
        ("comfy", "failed", None, None),
        ("other", "failed", None, None),
        ("ok", "succeeded", None, None),
    ]
    assert family_status_counts(rows) == {"failed": 2, "succeeded": 1}


def test_orphan_child_still_counted():
    # 父任务不在（被删了）：子任务照常算，和前端「父任务不在列表时照常显示」一致
    rows = [("ep", "failed", "gone", None), ("x", "canceled", None, None)]
    assert family_status_counts(rows) == {"failed": 1, "canceled": 1}


def test_self_reference_and_empty():
    assert family_status_counts([]) == {}
    assert family_status_counts([("a", "running", "a", "a")]) == {"running": 1}


def test_real_data_shape_five_failed_becomes_four():
    # 本地库里的实际情况：5 个失败里有 1 个是 render_episode 子任务
    rows = [
        ("06ba", "failed", None, None),
        ("9b86", "failed", "ac76", None),
        ("ac76", "failed", None, None),
        ("ed81", "failed", None, None),
        ("21ad", "failed", None, None),
    ]
    assert family_status_counts(rows)["failed"] == 4
