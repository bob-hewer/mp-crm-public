"""The size of an installation is independent of one editable JSON resource."""

from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.json_source import MAX_BUNDLE_BYTES
from mp_crm.core.configuration.resource_documents import (
    bundle_from_files,
    resource_files,
)


def test_independent_resources_exceed_old_bundle_limits() -> None:
    keys = [f"Example{idx}" for idx in range(120)]
    field_keys = [f"label{idx}" for idx in range(6)]
    entities = [
        {
            "formatVersion": 2,
            "persistence": "physical",
            "key": key,
            "titleField": "name",
            "fields": {"name": {"type": "short_text", "required": True}}
            | {field: {"type": "short_text"} for field in field_keys},
        }
        for key in keys
    ]
    text = "x" * 1800
    translations = {key: {"fields": dict.fromkeys(field_keys, text)} for key in keys}
    source = ConfigurationBundle.parse(
        {
            "formatVersion": 1,
            "entities": entities,
            "layouts": [],
            "navigation": None,
            "translations": {"en": {"common": {}, "entities": translations}},
        }
    )
    assert len(source.source.encode()) > MAX_BUNDLE_BYTES
    assert bundle_from_files(resource_files(source)).digest == source.digest
