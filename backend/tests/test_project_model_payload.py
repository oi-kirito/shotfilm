"""Project render payloads must carry the image model used for first frames."""

from app.api.projects import _image_only_models


def test_image_model_payload_uses_project_config():
    assert _image_only_models({"image_model": "agnes2:agnes-image-2.5-flash"}) == {
        "image_generation": "agnes2:agnes-image-2.5-flash"
    }


def test_image_model_payload_omits_empty_value():
    assert _image_only_models({}) == {}
