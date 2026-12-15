from scripts.openjutsu_preflight import audit_workflow


def test_preflight_reports_missing_nodes_and_models_without_submission():
    graph = {"1": {"class_type": "UNETLoader", "inputs": {"unet_name": "h3.safetensors"}},
             "2": {"class_type": "H3OneClickSwapPlan", "inputs": {}}}
    info = {"UNETLoader": {"input": {"required": {"unet_name": [["other.safetensors"]]}}}}
    report = audit_workflow(graph, info)
    assert report["ready"] is False
    assert report["missing_nodes"] == ["H3OneClickSwapPlan"]
    assert report["missing_models"][0]["file"] == "h3.safetensors"


def test_preflight_does_not_claim_ready_when_model_metadata_is_missing():
    graph = {"1": {"class_type": "UNETLoader", "inputs": {"unet_name": "h3.safetensors"}}}
    assert not audit_workflow(graph, {"UNETLoader": {}})["ready"]
    info = {"UNETLoader": {"input": {"required": {"unet_name": [["h3.safetensors"]]}}}}
    assert audit_workflow(graph, info)["ready"] is True
