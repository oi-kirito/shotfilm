"""Read-only ComfyUI preflight; never uploads media or starts generation."""

import argparse
import json
from pathlib import Path

import httpx

from app.services.comfyui import workflow_model_requirements

WORKFLOW = Path(__file__).resolve().parents[1] / "workflows/openjutsu/simple.api.json"


def audit_workflow(workflow: dict, object_info: dict) -> dict:
    classes = sorted({node["class_type"] for node in workflow.values()})
    missing_nodes = [name for name in classes if name not in object_info]
    missing_models, unchecked_models = [], []
    for class_type, input_name, filename in workflow_model_requirements(workflow):
        if class_type in missing_nodes:
            continue
        inputs = object_info[class_type].get("input") or {}
        definition = {**inputs.get("required", {}), **inputs.get("optional", {})}.get(input_name)
        options = definition[0] if isinstance(definition, list) and definition else None
        item = {"node": class_type, "input": input_name, "file": filename}
        if not isinstance(options, list):
            unchecked_models.append(item)
        elif filename not in options:
            missing_models.append(item)
    return {
        "ready": not (missing_nodes or missing_models or unchecked_models),
        "missing_nodes": missing_nodes,
        "missing_models": missing_models,
        "unchecked_models": unchecked_models,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", help="Reachable ComfyUI URL, not its frontend page")
    args = parser.parse_args()
    workflow = json.loads(WORKFLOW.read_text(encoding="utf-8"))
    if not args.base_url:
        print(json.dumps({
            "status": "not_connected",
            "required_nodes": sorted({node["class_type"] for node in workflow.values()}),
            "required_models": workflow_model_requirements(workflow),
        }, ensure_ascii=False, indent=2))
        return 0
    try:
        base = args.base_url.rstrip("/")
        with httpx.Client(timeout=30, follow_redirects=True) as client:
            responses = [client.get(f"{base}/{path}") for path in ("object_info", "queue", "system_stats")]
            for response in responses:
                response.raise_for_status()
        info, queue, stats = [response.json() for response in responses]
        report = audit_workflow(workflow, info)
        report["queue_running"] = len(queue.get("queue_running") or [])
        report["queue_pending"] = len(queue.get("queue_pending") or [])
        report["devices"] = [{key: device.get(key) for key in ("name", "vram_total", "vram_free")}
                             for device in stats.get("devices", [])]
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0 if report["ready"] else 1
    except (httpx.HTTPError, ValueError, TypeError, KeyError) as error:
        print(json.dumps({"ready": False, "error": str(error)}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
