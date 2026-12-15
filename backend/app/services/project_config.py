"""改项目设置（config_json）之前，先从库里拿最新的一份（打磨 13，11-25）。

为什么要有：config_json 是一整块 JSON，改它都是「读 → 改一个键 → 整块写回」。
后台长任务（剧本分析、拆分镜、衔接核验、人物检查）和慢接口（帮我写故事）在开始时就把项目读进了内存，
数据库会话又是 expire_on_commit=False（提交后不会自动重读），等几分钟后写回时，用的还是开始那一刻的旧快照——
这期间用户在设置里改的分辨率 / 视频模型 / 风格、在时间轴上设的断点，会被整块盖掉，而且没有任何提示。

规则：
- 写之前调 ``reload_config``：从库里重读 config_json，并对这一行加行锁（PostgreSQL 的 SELECT … FOR UPDATE；
  SQLite 不支持行锁，会自动忽略，SQLite 本身写入是串行的）。用户这边改设置的接口（PATCH /projects/{id}）
  也加了同一把行锁，两边就排上队了，不会互相吃掉对方的键。
- 内存里的 config_json 已经被改过、还没写进库（同一次事务里前面刚改过）时不重读，免得把自己刚改的丢掉。
- 测试替身 / 不是数据库对象 / 重读失败：一律退回内存里那份（和以前的行为一样），绝不因为这个让任务失败。
- 行锁到这次事务提交为止，所以调用方改完要尽快 flush / commit，别在拿着锁的时候再去调模型。
"""

from __future__ import annotations

import logging

logger = logging.getLogger(__name__)


def _has_pending_config_change(project) -> bool | None:
    """config_json 在内存里改过还没写库 → True；干净 → False；不是数据库对象 / 看不出来 → None。"""
    try:
        from sqlalchemy import inspect as sa_inspect

        state = sa_inspect(project)
    except Exception:  # noqa: BLE001 - 测试里的 SimpleNamespace 等
        return None
    try:
        if state.transient or state.pending or state.detached:
            return None
        return bool(state.attrs.config_json.history.has_changes())
    except Exception:  # noqa: BLE001
        return None


async def reload_config(session, project, *, lock: bool = True) -> dict:
    """返回一份可以直接改的 config（dict 副本）；能重读时先从库里重读（默认加行锁）。"""
    pending = _has_pending_config_change(project) if session is not None and project is not None else None
    refresh = getattr(session, "refresh", None) if session is not None else None
    if pending is False and refresh is not None:
        try:
            if lock:
                await refresh(project, attribute_names=["config_json"], with_for_update=True)
            else:
                await refresh(project, attribute_names=["config_json"])
        except TypeError:
            # 老式的 refresh 不认 with_for_update：不加锁重读一次
            try:
                await refresh(project, attribute_names=["config_json"])
            except Exception:  # noqa: BLE001
                logger.warning("重读项目设置失败，先用内存里那份", exc_info=True)
        except Exception:  # noqa: BLE001
            logger.warning("重读项目设置失败，先用内存里那份", exc_info=True)
    value = getattr(project, "config_json", None) if project is not None else None
    return dict(value) if isinstance(value, dict) else {}
