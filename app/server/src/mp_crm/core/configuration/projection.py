"""Pure resource projection; denied entities and fields are not translation keys."""

from __future__ import annotations

from copy import deepcopy
from typing import cast

from mp_crm.core.configuration.resource_validation import flatten_legacy_sections
from mp_crm.core.contracts.value_shapes import is_string_object


def project_navigation(
    entries: list[dict[str, object]], available: dict[str, dict[str, object]]
) -> list[dict[str, object]]:
    entries = flatten_legacy_sections(entries)
    parents = {entry.get("parentId") for entry in entries}
    visible: list[dict[str, object]] = []
    for entry in entries:
        kind = entry["kind"]
        if kind == "object":
            key = str(entry["objectKey"])
            if key in available:
                visible.append(deepcopy(available[key]) | deepcopy(entry))
        elif kind == "link" or (
            kind in {"folder", "section"} and entry["id"] not in parents
        ):
            visible.append(deepcopy(entry))
    used_parents = {
        item["parentId"] for item in visible if item.get("parentId") is not None
    }
    identifiers = {item["id"] for item in visible} | used_parents
    # Keep authored order and suppress groups containing only denied descendants.
    by_id = {item["id"]: item for item in visible}
    return [
        by_id.get(item["id"], deepcopy(item))
        for item in entries
        if item["id"] in identifiers
    ]


def project_translations(
    raw: dict[str, object], locale: str, objects: list[dict[str, object]]
) -> dict[str, object]:
    chosen, data = select_translation_locale(raw, locale)
    translated = cast("dict[str, dict[str, object]]", data["entities"])
    result: dict[str, object] = {}
    for item in objects:
        key = str(item["key"])
        fields = cast("list[dict[str, object]]", item["fields"])
        label_keys = {
            str(field["key"]): label_key
            for field in fields
            if isinstance(label_key := field.get("labelKey"), str)
        }
        source = translated.get(key, {"fields": {}})
        if key not in translated and not label_keys:
            continue
        visible_fields = {str(field["key"]) for field in fields}
        labels = cast("dict[str, str]", source["fields"])
        result[key] = {
            name: deepcopy(value) for name, value in source.items() if name != "fields"
        } | {
            "fields": {
                field: text for field, text in labels.items() if field in visible_fields
            },
            **({"fieldLabelKeys": label_keys} if label_keys else {}),
        }
    return {"locale": chosen, "common": deepcopy(data["common"]), "entities": result}


def select_translation_locale(
    raw: dict[str, object], locale: str
) -> tuple[str, dict[str, object]]:
    chosen = locale if locale in raw else "en"
    data = cast("dict[str, object]", raw.get(chosen, {"common": {}, "entities": {}}))
    return chosen, data


def translation_overrides(raw: object, locale: str) -> dict[str, object]:
    if not is_string_object(raw):
        return {}
    _, data = select_translation_locale(raw, locale)
    common = data["common"]
    return common if is_string_object(common) else {}
