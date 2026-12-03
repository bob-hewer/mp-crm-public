"""Sparse preference overrides grouped by the settings that validate each scope."""

from __future__ import annotations

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.presentation.preferences import DEFAULTS, validate_preferences
from mp_crm.records.errors import fail_value

_SCOPES = {
    "global": {
        "theme",
        "accentColor",
        "density",
        "sidebarCollapsed",
        "interfaceMode",
        "sidebarFolders",
        "cardWidths",
    },
    "localization": {"language", "timeZone"},
    "kanban": {"kanbanColumnWidth"},
    "calendar": {"calendar", "taskCalendar"},
    "tasks": {"taskDayStart"},
    "notifications": {"notifications"},
    "dashboard": {"dashboard"},
}
_OBJECT_SCOPES = {
    "objectViews": {
        "view",
        "cardRelatedFields",
        "paneWidth",
        "metricPresets",
        "favoriteOverdue",
        "hideTaskStageHint",
    },
    "tables": {
        "columns",
        "columnOrder",
        "widths",
        "sort",
        "rowHeight",
        "relatedTables",
    },
    "kanban": {"kanbanFields", "hiddenKanbanColumns"},
    "calendar": {"allDayHeight"},
}


def merge_preferences(
    base: dict[str, object], overrides: dict[str, object]
) -> dict[str, object]:
    result = dict(base)
    for key, value in overrides.items():
        previous = result.get(key)
        result[key] = (
            merge_preferences(previous, value)
            if is_string_object(previous) and is_string_object(value)
            else value
        )
    return result


def _difference(
    values: dict[str, object], base: dict[str, object]
) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in values.items():
        previous = base.get(key)
        if key in base and value == previous:
            continue
        if is_string_object(value) and is_string_object(previous):
            changed = _difference(value, previous)
            if changed:
                result[key] = changed
        else:
            result[key] = value
    return result


def validate_instance_preferences(raw: object) -> dict[str, object]:
    """The portable instance document stores only its declared preference changes."""
    if not is_string_object(raw):
        fail_value("Instance preferences must be an object")
    normalized = validate_preferences(merge_preferences(DEFAULTS, raw))
    return _difference(normalized, DEFAULTS)


def encode_preference_overrides(
    values: dict[str, object], baseline: dict[str, object]
) -> dict[str, object]:
    changes = _difference(values, baseline)
    scopes: dict[str, dict[str, object]] = {}
    for scope, keys in _SCOPES.items():
        if section := {key: changes[key] for key in keys if key in changes}:
            scopes[scope] = section
    records = changes.get("records")
    if is_string_object(records):
        for scope, keys in _OBJECT_SCOPES.items():
            section = {
                owner: selected
                for owner, settings in records.items()
                if is_string_object(settings)
                and (
                    selected := {key: settings[key] for key in keys if key in settings}
                )
            }
            if section:
                scopes.setdefault(scope, {})["records"] = section
    return {"scopes": scopes}


def _scope_values(scope: str, section: object) -> dict[str, object]:
    if (
        not is_string_object(section)
        or scope not in _SCOPES.keys() | _OBJECT_SCOPES.keys()
    ):
        fail_value("Invalid stored preference scope")
    ordinary = {key: value for key, value in section.items() if key != "records"}
    if ordinary.keys() - _SCOPES.get(scope, set()):
        fail_value("Preferences belong to a different scope")
    if "records" in section:
        records = section["records"]
        if (
            not is_string_object(records)
            or scope not in _OBJECT_SCOPES
            or any(
                not is_string_object(settings)
                or settings.keys() - _OBJECT_SCOPES[scope]
                for settings in records.values()
            )
        ):
            fail_value("Invalid stored object view scope")
    return section


def effective_preferences(
    stored: object, baseline: dict[str, object]
) -> dict[str, object]:
    if not is_string_object(stored):
        fail_value("Invalid stored preferences")
    if "scopes" not in stored:
        # Legacy full snapshots did not distinguish an explicit factory value
        # from a copied default. Keep all distinguishable user choices.
        return merge_preferences(baseline, _difference(stored, DEFAULTS))
    scopes = stored["scopes"]
    if set(stored) != {"scopes"} or not is_string_object(scopes):
        fail_value("Invalid stored preference scopes")
    overrides: dict[str, object] = {}
    for key, section in scopes.items():
        overrides = merge_preferences(overrides, _scope_values(key, section))
    return merge_preferences(baseline, overrides)
