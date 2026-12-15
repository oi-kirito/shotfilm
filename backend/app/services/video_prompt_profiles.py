"""Video prompt profiles.

The profile controls how a model-facing prompt is assembled. Transport
differences stay in ``services/ark/video.py`` so prompt and protocol can evolve
independently.
"""

from dataclasses import dataclass
from typing import Literal


DialogueMode = Literal["speech_arg", "prompt_tail", "document"]
HeadMode = Literal["primary", "rich", "none"]
CharacterReferenceMode = Literal["bust", "sheet"]


@dataclass(frozen=True)
class VideoPromptProfile:
    name: str
    dialogue_mode: DialogueMode
    head_mode: HeadMode
    add_no_speech_rule: bool
    add_first_frame_lock: bool
    reference_audio: bool

    @property
    def uses_native_speech(self) -> bool:
        return self.dialogue_mode == "speech_arg"


SEEDANCE = VideoPromptProfile(
    name="seedance",
    dialogue_mode="speech_arg",
    head_mode="primary",
    add_no_speech_rule=False,
    add_first_frame_lock=False,
    reference_audio=False,
)
AGNES = VideoPromptProfile(
    name="agnes",
    dialogue_mode="prompt_tail",
    head_mode="rich",
    add_no_speech_rule=True,
    add_first_frame_lock=True,
    reference_audio=True,
)
H3 = VideoPromptProfile(
    name="h3",
    dialogue_mode="document",
    head_mode="none",
    add_no_speech_rule=False,
    add_first_frame_lock=False,
    reference_audio=True,
)
GENERIC = VideoPromptProfile(
    name="generic",
    dialogue_mode="document",
    head_mode="primary",
    add_no_speech_rule=True,
    add_first_frame_lock=True,
    reference_audio=False,
)
MUSE = VideoPromptProfile(
    name="muse",
    dialogue_mode="document",
    head_mode="none",
    add_no_speech_rule=True,
    add_first_frame_lock=True,
    reference_audio=False,
)

PROFILES = {profile.name: profile for profile in (SEEDANCE, AGNES, H3, GENERIC, MUSE)}


def video_prompt_profile(name: object) -> VideoPromptProfile | None:
    return PROFILES.get(str(name or "").strip().lower())


def infer_video_prompt_profile(
    upstream_model: str | None, provider_protocol: str | None
) -> str:
    """Infer only when a model entry has no explicit prompt profile."""
    protocol = (provider_protocol or "").strip().lower()
    model = (upstream_model or "").strip().lower()
    if protocol == "muse2api":
        return MUSE.name
    if "minimax" in model and "h3" in model:
        return H3.name
    if protocol == "ark":
        return SEEDANCE.name
    if protocol in ("openai", "agnes"):
        return AGNES.name
    if protocol == "media":
        return H3.name
    if not protocol and "seedance" in model:
        return SEEDANCE.name
    return GENERIC.name


def resolve_video_prompt_profile(entry, provider_protocol: str | None = None):
    """Resolve an entry's prompt profile without changing its transport protocol."""
    caps = getattr(entry, "capabilities", None)
    if isinstance(caps, dict):
        protocol = str(caps.get("video_protocol") or provider_protocol or "")
        explicit = video_prompt_profile(caps.get("prompt_profile"))
        # Earlier Muse entries were seeded with generic before a dedicated profile existed.
        if explicit is GENERIC and protocol == "muse2api":
            return MUSE
        if explicit is not None:
            return explicit
    else:
        protocol = provider_protocol or ""
    name = infer_video_prompt_profile(getattr(entry, "upstream_model", ""), protocol)
    return video_prompt_profile(name) or GENERIC


def resolve_character_reference_mode(
    entry=None, overrides: dict | None = None
) -> CharacterReferenceMode:
    """Resolve whether video references keep the full character sheet.

    ``bust`` is the safe default because many models treat every panel in a
    multi-view sheet as a separate person. A model or ComfyUI workflow can opt
    into ``sheet`` when it is designed to consume multi-view references.
    """
    value = (overrides or {}).get("character_reference_mode")
    if not value and entry is not None:
        caps = getattr(entry, "capabilities", None)
        if isinstance(caps, dict):
            value = caps.get("character_reference_mode")
    normalized = str(value or "").strip().lower()
    return "sheet" if normalized in {"sheet", "multi_view", "multiview"} else "bust"
