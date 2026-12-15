"""11-24：设置页「采样步数」——PATCH /comfy/workflows/{id} 的 fixed_values。"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.api import comfyui as api
from app.schemas import ComfyWorkflowPatch


def _row(field_map=None):
    return SimpleNamespace(
        id="w1", user_id="u1", project_id=None, name="U24", enabled=True,
        workflow_json={"8": {"class_type": "MiniMaxH3DualClockSamplerT8", "inputs": {"steps": 8}}},
        field_map=field_map if field_map is not None else {"steps": {"path": "8.inputs.steps", "label": "步数"}},
        output_node_id="21", output_type="video",
    )


def _session(row):
    return SimpleNamespace(get=AsyncMock(return_value=row), flush=AsyncMock())


@pytest.mark.asyncio
async def test_set_and_clear_steps():
    row = _row()
    user = SimpleNamespace(id="u1")
    await api.patch_workflow("w1", ComfyWorkflowPatch(fixed_values={"steps": 6}), user, _session(row))
    assert row.field_map["steps"] == {"path": "8.inputs.steps", "label": "步数", "value": 6}
    await api.patch_workflow("w1", ComfyWorkflowPatch(fixed_values={"steps": None}), user, _session(row))
    assert "value" not in row.field_map["steps"]


@pytest.mark.asyncio
async def test_rejects_out_of_range_unknown_and_unmapped():
    user = SimpleNamespace(id="u1")
    for body in ({"steps": 0}, {"steps": 99}, {"seed": 1}):
        with pytest.raises(HTTPException):
            await api.patch_workflow("w1", ComfyWorkflowPatch(fixed_values=body), user, _session(_row()))
    with pytest.raises(HTTPException):
        await api.patch_workflow("w1", ComfyWorkflowPatch(fixed_values={"steps": 6}), user, _session(_row({})))


@pytest.mark.asyncio
async def test_other_options_still_work_without_fixed_values():
    row = _row()
    await api.patch_workflow(
        "w1", ComfyWorkflowPatch(character_reference_mode="sheet"), SimpleNamespace(id="u1"), _session(row),
    )
    assert row.field_map["character_reference_mode"] == "sheet"
    assert "value" not in row.field_map["steps"]
