"""Codec for individual editable resources and their effective configuration."""

from pathlib import Path
from typing import cast

from mp_crm.core.configuration.bundle import FORMAT_VERSION, ConfigurationBundle
from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.contracts.value_shapes import is_string_object

_COLLECTIONS = {
    "catalogs": ("catalogs", "key"),
    "pipelines": ("pipelines", "objectKey"),
    "workflows": ("workflows", "id"),
    "workflow-actions": ("workflowActions", "id"),
}


def _rows(value: object) -> list[dict[str, object]]:
    # ConfigurationBundle.parse has already validated each resource.
    return cast("list[dict[str, object]]", value)


def resource_files(bundle: ConfigurationBundle) -> dict[Path, object]:
    return payload_files(bundle.payload())


def payload_files(payload: dict[str, object]) -> dict[Path, object]:
    files: dict[Path, object] = {}
    for item in _rows(payload["entities"]):
        entity = item.copy()
        root = Path("objects") / str(entity["key"])
        for section in ("fields", "relations", "indexes"):
            if section in entity:
                files[root / f"{section}.json"] = entity.pop(section)
        files[root / "definition.json"] = entity
    for layout in _rows(payload["layouts"]):
        root = Path("objects") / str(layout["entity"]) / "layouts"
        files[root / f"{layout['kind']}.json"] = layout
    for directory, (section, key) in _COLLECTIONS.items():
        for resource in _rows(payload.get(section, [])):
            files[Path(directory) / f"{resource[key]}.json"] = resource
    if payload.get("preferences"):
        files[Path("settings/preferences.json")] = payload["preferences"]
    if payload["navigation"] is not None:
        files[Path("navigation/main.json")] = payload["navigation"]
    files.update(_translation_documents(payload["translations"]))
    return files


def _translation_documents(value: object) -> dict[Path, object]:
    files: dict[Path, object] = {}
    translations = cast("dict[str, dict[str, object]]", value)
    for locale, labels in translations.items():
        files[Path("i18n") / locale / "common.json"] = labels["common"]
        by_object = cast("dict[str, object]", labels["entities"])
        for key, entries in by_object.items():
            files[Path("objects") / key / "i18n" / f"{locale}.json"] = entries
    return files


def _collection_overlay(relative: Path) -> bool:
    return relative.parent.parent == Path("objects") and relative.name in {
        "definition.json",
        "fields.json",
        "relations.json",
    }


def merge_resource_files(
    files: dict[Path, object], defaults: dict[Path, object]
) -> dict[Path, object]:
    effective = defaults.copy()
    for relative, value in files.items():
        default = defaults.get(relative)
        if (
            _collection_overlay(relative)
            and is_string_object(default)
            and is_string_object(value)
        ):
            # A null member suppresses an inherited key. Removing the override
            # from the document restores the installed factory value.
            effective[relative] = {
                key: item
                for key, item in (default | value).items()
                if item is not None or key not in default or key not in value
            }
        else:
            effective[relative] = value
    return effective


def bundle_from_files(files: dict[Path, object]) -> ConfigurationBundle:
    return ConfigurationBundle.parse(payload_from_files(files), installed=True)


def payload_from_files(files: dict[Path, object]) -> dict[str, object]:
    entities: dict[str, dict[str, object]] = {}
    layouts: list[object] = []
    collections = {section: list[object]() for section, _ in _COLLECTIONS.values()}
    common: dict[str, object] = {}
    labels: dict[str, dict[str, object]] = {}
    singletons: dict[Path, object] = {}
    for path, value in files.items():
        match path.with_suffix("").parts:
            case ("objects", key, "definition") if (
                is_string_object(value) and value.get("key") == key
            ):
                _check_definition(path, value)
                entities.setdefault(key, {}).update(value)
            case ("objects", key, section) if section in {
                "fields",
                "relations",
                "indexes",
            }:
                entities.setdefault(key, {})[section] = value
            case ("objects", key, "layouts", kind) if (
                is_string_object(value)
                and value.get("entity") == key
                and value.get("kind") == kind
            ):
                layouts.append(value)
            case ("objects", key, "i18n", locale):
                labels.setdefault(locale, {})[key] = value
            case ("i18n", locale, "common"):
                common[locale] = value
            case (directory, key) if directory in _COLLECTIONS:
                section, field = _COLLECTIONS[directory]
                if not is_string_object(value) or value.get(field) != key:
                    message = (
                        f"{path.as_posix()}: resource {field} must match its filename"
                    )
                    raise ConfigurationInvalidError(message)
                collections[section].append(value)
            case ("settings", "preferences") | ("navigation", "main"):
                singletons[path] = value
            case _:
                message = f"Unknown metadata resource or mismatched identity: {path}"
                raise ConfigurationInvalidError(message)
    return {
        "formatVersion": FORMAT_VERSION,
        "preferences": singletons.get(Path("settings/preferences.json"), {}),
        "entities": _object_documents(entities),
        "layouts": layouts,
        **collections,
        "translations": {
            locale: {
                "common": common.get(locale, {}),
                "entities": labels.get(locale, {}),
            }
            for locale in common.keys() | labels.keys()
        },
        "navigation": singletons.get(Path("navigation/main.json")),
    }


def _check_definition(path: Path, value: dict[str, object]) -> None:
    separate = value.keys() & {"fields", "relations", "indexes"}
    if separate:
        name = sorted(separate)[0]
        message = f"{path.as_posix()}: {name} belongs in {name}.json"
        raise ConfigurationInvalidError(message)


def _object_documents(
    entities: dict[str, dict[str, object]],
) -> list[dict[str, object]]:
    for key, entity in entities.items():
        if entity.get("key") != key:
            message = f"objects/{key}/definition.json: missing object definition"
            raise ConfigurationInvalidError(message)
    return list(entities.values())


def editable_files(
    effective: dict[Path, object], defaults: dict[Path, object]
) -> dict[Path, object]:
    result = _absent_factory_sections(effective, defaults)
    for path, value in effective.items():
        default = defaults.get(path)
        if path in defaults and value == default:
            continue
        if (
            _collection_overlay(path)
            and is_string_object(default)
            and is_string_object(value)
        ):
            result[path] = {
                key: value.get(key)
                for key in default.keys() | value.keys()
                if key not in value or key not in default or default[key] != value[key]
            }
        else:
            result[path] = value
    return result


def _absent_factory_sections(
    effective: dict[Path, object], defaults: dict[Path, object]
) -> dict[Path, object]:
    result: dict[Path, object] = {}
    for path in defaults.keys() - effective.keys():
        if path.name == "definition.json":
            message = f"{path.as_posix()}: removal of a factory object is unsupported"
            raise ConfigurationInvalidError(message)
        default = defaults[path]
        if path.name == "relations.json" and is_string_object(default):
            result[path] = dict.fromkeys(default)
        elif path.name == "indexes.json":
            result[path] = []
    return result
