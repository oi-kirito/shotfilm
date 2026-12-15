"""任务处理器集合。

**每新增一个 handler 模块，都要在这里 import 一次**，否则 @register 不执行，
任务会因为「未注册的任务类型」直接创建失败。
"""

from app.services.tasks.handlers import chat  # noqa: F401
from app.services.tasks.handlers import audio  # noqa: F401
from app.services.tasks.handlers import character_check  # noqa: F401
from app.services.tasks.handlers import comic  # noqa: F401
from app.services.tasks.handlers import comfyui  # noqa: F401
from app.services.tasks.handlers import episode_export  # noqa: F401
from app.services.tasks.handlers import h3_precompile  # noqa: F401
from app.services.tasks.handlers import image  # noqa: F401
from app.services.tasks.handlers import junction_verify  # noqa: F401
from app.services.tasks.handlers import video  # noqa: F401

__all__ = ["audio", "character_check", "chat", "comic", "comfyui", "episode_export", "h3_precompile", "image",
           "junction_verify", "video"]
