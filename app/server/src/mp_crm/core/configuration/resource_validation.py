"""Validate navigation and translations without reading or mutating storage."""

from __future__ import annotations

import re
from urllib.parse import unquote, urlsplit
from uuid import UUID

from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.configuration.json_source import object_value
from mp_crm.core.configuration.translation_parameters import TranslationParameters
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object

CONTROL_CHARACTER_MAX = 32


MAX_NAVIGATION = 200
MAX_LOCALES = 16
MAX_LABEL = 120
MAX_TARGET_LENGTH = 2048
MAX_URL_DECODING_PASSES = 3
MAX_TRANSLATION_LENGTH = 2000
_LOCALE = re.compile(r"[a-z]{2,3}(?:-[A-Z]{2})?")
_KEY = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{0,119}")
_ICON = re.compile(r"[A-Za-z0-9_-]{1,80}")
_COLOR = re.compile(r"#[0-9a-fA-F]{6}")


def label(value: object, maximum: int = MAX_LABEL) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        error_message = "Resource label is invalid"
        raise ConfigurationInvalidError(error_message)
    if any(ord(char) < CONTROL_CHARACTER_MAX for char in value):
        error_message = "Resource label contains control characters"
        raise ConfigurationInvalidError(error_message)
    return value.strip()


def _identifier(value: object) -> str:
    if not isinstance(value, str):
        error_message = "Navigation identifier must be a UUID"
        raise ConfigurationInvalidError(error_message)
    try:
        return str(UUID(value))
    except ValueError:
        error_message = "Navigation identifier must be a UUID"
        raise ConfigurationInvalidError(error_message) from None


def _check_decoded_target(value: str) -> None:
    decoded = value
    for _ in range(MAX_URL_DECODING_PASSES):
        if any(ord(char) <= CONTROL_CHARACTER_MAX or char == "\\" for char in decoded):
            error_message = "Navigation target contains unsafe characters"
            raise ConfigurationInvalidError(error_message)
        if decoded.startswith("//"):
            error_message = "Protocol-relative navigation is not supported"
            raise ConfigurationInvalidError(error_message)
        next_value = unquote(decoded)
        if next_value == decoded:
            break
        decoded = next_value


def safe_target(value: object) -> str:
    if not isinstance(value, str) or not value or len(value) > MAX_TARGET_LENGTH:
        error_message = "Navigation target is invalid"
        raise ConfigurationInvalidError(error_message)
    _check_decoded_target(value)
    try:
        parts = urlsplit(value)
        if value.startswith("/"):
            return value
        if parts.scheme.lower() in {"http", "https"}:
            if (
                not parts.hostname
                or parts.username is not None
                or parts.password is not None
            ):
                error_message = "Navigation URL is invalid"
                raise ConfigurationInvalidError(error_message)
            _ = parts.port
            return value
        if parts.scheme.lower() in {"mailto", "tel"} and parts.path:
            return value
    except ValueError:
        pass
    error_message = "Navigation requires an allowed link scheme"
    raise ConfigurationInvalidError(error_message)


def _navigation_appearance(item: dict[str, object], kind: object) -> dict[str, str]:
    if kind != "folder":
        if "icon" in item or "color" in item:
            error_message = "Only folders support icon and color"
            raise ConfigurationInvalidError(error_message)
        return {}
    icon, color = item.get("icon", "folder"), item.get("color", "#71717a")
    if not isinstance(icon, str) or not _ICON.fullmatch(icon):
        error_message = "Folder icon is invalid"
        raise ConfigurationInvalidError(error_message)
    if not isinstance(color, str) or not _COLOR.fullmatch(color):
        error_message = "Folder color is invalid"
        raise ConfigurationInvalidError(error_message)
    return {"icon": icon, "color": color.lower()}


def _navigation_entry(raw: object, entity_keys: set[str]) -> dict[str, object]:
    item = object_value(
        raw,
        {"id", "kind", "label", "parentId", "objectKey", "target", "icon", "color"},
        {"id", "kind", "label", "parentId"},
    )
    identity = _identifier(item["id"])
    kind = item["kind"]
    if kind not in ("folder", "section", "object", "link"):
        message = "Unknown navigation kind"
        raise ConfigurationInvalidError(message)
    parsed: dict[str, object] = {
        "id": identity,
        "kind": kind,
        "label": label(item["label"]),
        "parentId": None if item["parentId"] is None else _identifier(item["parentId"]),
    }
    if kind == "object":
        object_key = item.get("objectKey")
        if (
            not isinstance(object_key, str)
            or object_key not in entity_keys
            or "target" in item
        ):
            message = "Navigation references an unknown entity"
            raise ConfigurationInvalidError(message)
        parsed["objectKey"] = object_key
    elif kind == "link":
        if "objectKey" in item:
            raise ConfigurationInvalidError
        parsed["target"] = safe_target(item.get("target"))
    elif "objectKey" in item or "target" in item:
        message = "Navigation groups cannot reference objects or links"
        raise ConfigurationInvalidError(message)
    parsed.update(_navigation_appearance(item, kind))
    return parsed


def flatten_legacy_sections(
    entries: list[dict[str, object]],
) -> list[dict[str, object]]:
    """Materialize the old display order when reading a stored container section."""
    sections = {item["id"] for item in entries if item["kind"] == "section"}
    children: dict[object, list[dict[str, object]]] = {}
    for item in entries:
        if item["parentId"] in sections and item["kind"] != "section":
            children.setdefault(item["parentId"], []).append(item)
    if not children:
        return entries
    result: list[dict[str, object]] = []
    for item in entries:
        if item["parentId"] in children and item["kind"] != "section":
            continue
        result.append(item)
        result.extend(
            child | {"parentId": None} for child in children.get(item["id"], ())
        )
    return result


def navigation(
    value: object, entity_keys: set[str], *, installed: bool = False
) -> list[dict[str, object]] | None:
    if value is None:
        return None
    if not is_object_array(value) or len(value) > MAX_NAVIGATION:
        error_message = "Navigation must be a bounded array or null"
        raise ConfigurationInvalidError(error_message)
    result: list[dict[str, object]] = []
    ids: set[str] = set()
    for raw in value:
        parsed = _navigation_entry(raw, entity_keys)
        identity = str(parsed["id"])
        if identity in ids:
            message = "Duplicate navigation identifier"
            raise ConfigurationInvalidError(message)
        ids.add(identity)
        result.append(parsed)
    if installed:
        result = flatten_legacy_sections(result)
    folders = {item["id"] for item in result if item["kind"] == "folder"}
    for item in result:
        parent = item["parentId"]
        if parent is not None and (
            item["kind"] in {"folder", "section"} or parent not in folders
        ):
            message = "Only objects and links can be placed inside a navigation folder"
            raise ConfigurationInvalidError(message)
    return result


def _labels(value: object) -> dict[str, str]:
    if not is_string_object(value):
        error_message = "Translation entries must be an object"
        raise ConfigurationInvalidError(error_message)
    result: dict[str, str] = {}
    for key, text in value.items():
        if not _KEY.fullmatch(key):
            error_message = "Invalid translation key"
            raise ConfigurationInvalidError(error_message)
        result[key] = label(text, MAX_TRANSLATION_LENGTH)
    return result


def translations(value: object, fields: dict[str, set[str]]) -> dict[str, object]:
    if not is_string_object(value) or len(value) > MAX_LOCALES:
        error_message = "Translations must contain a bounded locale map"
        raise ConfigurationInvalidError(error_message)
    result: dict[str, object] = {}
    parameters = TranslationParameters()
    for locale, raw in value.items():
        if not _LOCALE.fullmatch(locale):
            error_message = "Invalid locale identifier"
            raise ConfigurationInvalidError(error_message)
        data = object_value(raw, {"common", "entities"}, {"common", "entities"})
        common = _labels(data["common"])
        if any(not key.startswith("ui.") for key in common):
            error_message = "Common translations use the ui. namespace"
            raise ConfigurationInvalidError(error_message)
        for key, text in common.items():
            parameters.validate(locale, key, text)
        if not is_string_object(data["entities"]):
            raise ConfigurationInvalidError
        entities = _entity_labels(data["entities"], fields, locale, parameters)
        result[locale] = {"common": common, "entities": entities}
    return result


def _entity_labels(
    raw_entities: dict[str, object],
    fields: dict[str, set[str]],
    locale: str,
    parameters: TranslationParameters,
) -> dict[str, object]:
    entities: dict[str, object] = {}
    for key, raw_entity in raw_entities.items():
        if key not in fields:
            error_message = "Translation references an unknown entity"
            raise ConfigurationInvalidError(error_message)
        entity = object_value(raw_entity, {"singular", "plural", "fields"}, {"fields"})
        names = _labels(entity["fields"])
        if not set(names) <= fields[key]:
            error_message = "Translation references an unknown field"
            raise ConfigurationInvalidError(error_message)
        for field, text in names.items():
            parameters.validate(locale, f"objects/{key}/fields/{field}", text)
        labels = {
            name: label(entity[name])
            for name in ("singular", "plural")
            if name in entity
        }
        for name, text in labels.items():
            parameters.validate(locale, f"objects/{key}/{name}", text)
        entities[key] = {"fields": names, **labels}
    return entities
