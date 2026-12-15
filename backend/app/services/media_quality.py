"""A review belongs to one concrete output, not every future render of a shot."""


def media_review(item) -> dict:
    review = getattr(item, "quality_review", None)
    url = getattr(item, "video_url", None)
    if (
        isinstance(review, dict)
        and url
        and review.get("video_url") == url
        and (
            not hasattr(item, "version")
            or review.get("prompt_version") == item.version
        )
        and getattr(item, "video_status", getattr(item, "status", "")) != "stale"
        and review.get("status") in ("passed", "failed", "pending_review")
    ):
        return review
    return {"status": "pending_review", "reason": "当前视频没有有效验收记录"}


def continuity_source_verified(item) -> bool:
    return bool(getattr(item, 'video_url', None)) and (
        getattr(item, 'video_status', getattr(item, 'status', '')) == 'ready'
    )


def save_media_review(ctx, item, key: str, url: str, *, dialogue: bool = False) -> None:
    # Old review metadata is not a generation state and must not gate continuation.
    item.quality_review = None
