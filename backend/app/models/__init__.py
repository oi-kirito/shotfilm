"""ORM 模型汇总。

`db.init_db()` 会 import 本模块，确保所有表都注册进 Base.metadata。
"""

from app.models.asset import Asset
from app.models.base import Base, Timestamped, UUIDPk, new_uuid, utcnow
from app.models.canvas import CanvasDocument
from app.models.cms import CmsContent, CmsOutlet
from app.models.commerce import CreditPack, Order
from app.models.comfyui import CloudAccountKey, ComfyInstance, ComfyJob, ComfyWorkflow
from app.models.conversation import Conversation, Message
from app.models.credits import (
    CreditGrant,
    CreditHold,
    CreditLedger,
    CreditWallet,
    RedeemCode,
)
from app.models.model_route import AppSetting, ModelEntry, ModelProvider
from app.models.project import (
    ProjectClipVersion,
    Project,
    ProjectAsset,
    ProjectClip,
    ProjectEpisode,
    ProjectFragment,
    ProjectFragmentVersion,
    ProjectScript,
    PromptTemplate,
    ProjectType,
    QaRuleCandidate,
)
from app.models.project_canvas import CanvasNodeRun, CanvasRun, ProjectCanvas
from app.models.task import TaskEvent, TaskRun, TaskStep, TaskTarget
from app.models.user import User, UserApiKey

__all__ = [
    "Base",
    "Timestamped",
    "UUIDPk",
    "new_uuid",
    "utcnow",
    # user
    "User",
    "UserApiKey",
    # credits
    "CreditWallet",
    "CreditGrant",
    "CreditLedger",
    "CreditHold",
    "RedeemCode",
    # model routing
    "ModelProvider",
    "ModelEntry",
    "AppSetting",
    # conversation
    "Conversation",
    "Message",
    # asset
    "Asset",
    "CanvasDocument",
    # project
    "Project",
    "ProjectScript",
    "ProjectEpisode",
    "ProjectAsset",
    "ProjectFragment",
    "ProjectFragmentVersion",
    "ProjectClip",
    "ProjectCanvas",
    "CanvasRun",
    "CanvasNodeRun",
    "PromptTemplate",
    "ProjectType",
    "QaRuleCandidate",
    # task
    "TaskRun",
    "TaskStep",
    "TaskEvent",
    "TaskTarget",
    # cms
    "CmsOutlet",
    "CmsContent",
    # commerce
    "CreditPack",
    "Order",
    # comfyui
    "ComfyInstance",
    "ComfyWorkflow",
    "ComfyJob",
    "CloudAccountKey",
]
