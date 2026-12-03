"""Map configuration resources to selectable archive sections."""

import hashlib
import json
from collections.abc import Mapping
from typing import cast

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.contracts.value_shapes import is_string_object

_RESOURCES = {
    "entities": ("entity", ("key",)),
    "layouts": ("layout", ("entity", "kind")),
    "pipelines": ("pipeline", ("objectKey",)),
    "workflows": ("workflowDraft", ("id",)),
    "workflowActions": ("workflowAction", ("id",)),
}
_SINGLE = {
    "catalogs": "catalogs",
    "navigation": "navigation",
    "translations": "translations",
    "instancePreferences": "preferences",
}


def pack_json(value: object) -> bytes:
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode()


def revision(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def configuration_sections(bundle: dict[str, object]) -> dict[str, bytes]:
    sections = {
        key: pack_json(bundle[field])
        for key, field in _SINGLE.items()
        if field in bundle
    }
    for collection, (prefix, fields) in _RESOURCES.items():
        for resource in cast("list[dict[str, object]]", bundle.get(collection, [])):
            section = ":".join([prefix, *(str(resource[field]) for field in fields)])
            sections[section] = pack_json(resource)
    return sections


def merge_configuration(
    current: dict[str, object], selected: Mapping[str, bytes]
) -> dict[str, object]:
    """Merge selected resources without removing other installed objects/layouts."""
    merged = configuration_sections(current)
    for section, payload in selected.items():
        if section in _SINGLE:
            merged[section] = payload
            continue
        prefix, _, _key = section.partition(":")
        match = next(
            (fields for name, fields in _RESOURCES.values() if name == prefix), None
        )
        if match is None:
            msg = f"Unknown configuration section {section}"
            raise InvalidBackupError(msg)
        resource = json.loads(payload)
        if not is_string_object(resource) or section != ":".join(
            [prefix, *(str(resource.get(field, "")) for field in match)]
        ):
            msg = f"Configuration section key mismatch: {section}"
            raise InvalidBackupError(msg)
        merged[section] = payload
    result: dict[str, object] = {"formatVersion": current["formatVersion"]}
    for key, field in _SINGLE.items():
        if key in merged:
            result[field] = json.loads(merged[key])
    for collection, (prefix, _) in _RESOURCES.items():
        result[collection] = [
            json.loads(payload)
            for key, payload in sorted(merged.items())
            if key.startswith(f"{prefix}:")
        ]
    return result
