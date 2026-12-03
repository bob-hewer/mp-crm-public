"""Bounded private view preferences in the existing JSON resource."""

from uuid import UUID

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.presentation.parsing import NODE_KEY, OBJECT_KEY
from mp_crm.records.errors import fail_value

MAX_OBJECTS = 500
MAX_FIELDS = 200
MAX_RELATED_TABLES = 200
MAX_COLUMNS = 1000
MAX_FIELD_LENGTH = 63
MAX_DISPLAY_PATH = MAX_FIELD_LENGTH * 2 + 1
MIN_WIDTH = 80
MAX_WIDTH = 1600
MIN_ALL_DAY = 24
MAX_ALL_DAY = 600
MIN_PANE_WIDTH = 240


def _strings(value: object, maximum: int, length: int) -> bool:
    if not is_object_array(value) or len(value) > maximum:
        return False
    if not all(isinstance(item, str) and 0 < len(item) <= length for item in value):
        return False
    return len(value) == len({str(item) for item in value})


def _sort(value: object) -> bool:
    return (
        is_string_object(value)
        and set(value) == {"field", "direction"}
        and isinstance(value["field"], str)
        and 0 < len(value["field"]) <= MAX_FIELD_LENGTH
        and value["direction"] in ("asc", "desc")
    )


def _widths(value: object, key_length: int = MAX_DISPLAY_PATH) -> bool:
    return (
        is_string_object(value)
        and len(value) <= MAX_FIELDS
        and all(
            0 < len(field) <= key_length
            and type(width) is int
            and MIN_WIDTH <= width <= MAX_WIDTH
            for field, width in value.items()
        )
    )


def _related_table_key(key: str) -> bool:
    widget, separator, target = key.partition(":")
    return bool(
        separator and NODE_KEY.fullmatch(widget) and OBJECT_KEY.fullmatch(target)
    )


def _related_table(value: object) -> bool:
    if not is_string_object(value) or set(value) - {"columns", "columnOrder", "widths"}:
        return False
    return all(
        _widths(setting)
        if name == "widths"
        else _strings(setting, MAX_FIELDS, MAX_DISPLAY_PATH)
        for name, setting in value.items()
    )


def _related_tables(value: object) -> bool:
    return (
        is_string_object(value)
        and len(value) <= MAX_RELATED_TABLES
        and all(
            _related_table_key(key) and _related_table(setting)
            for key, setting in value.items()
        )
    )


def _metric_presets(setting: object) -> bool:
    if not is_string_object(setting) or set(setting) - {
        "overdue",
        "blocked",
        "waiting",
        "arrived",
        "completed",
    }:
        return False
    try:
        return all(
            value is None or str(UUID(str(value))) == value
            for value in setting.values()
        )
    except ValueError:
        return False


def _valid(name: str, setting: object) -> bool:
    choices = {
        "view": ("table", "kanban", "calendar"),
        "rowHeight": ("small", "medium", "large"),
    }
    if name in choices:
        return setting in choices[name]
    if name in {
        "columns",
        "columnOrder",
        "kanbanFields",
        "cardRelatedFields",
        "hiddenKanbanColumns",
    }:
        return _strings(
            setting,
            MAX_COLUMNS if name == "hiddenKanbanColumns" else MAX_FIELDS,
            120 if name == "hiddenKanbanColumns" else MAX_DISPLAY_PATH,
        )
    if name in {"favoriteOverdue", "hideTaskStageHint"}:
        return type(setting) is bool
    if name == "allDayHeight":
        return type(setting) is int and MIN_ALL_DAY <= setting <= MAX_ALL_DAY
    if name == "paneWidth":
        return type(setting) is int and MIN_PANE_WIDTH <= setting <= MAX_WIDTH
    validator = {
        "sort": _sort,
        "widths": _widths,
        "metricPresets": _metric_presets,
        "relatedTables": _related_tables,
    }.get(name)
    return validator is not None and validator(setting)


def validate_record_preferences(raw: object) -> None:
    if not is_string_object(raw) or len(raw) > MAX_OBJECTS:
        fail_value("Invalid record preferences")
    for key, value in raw.items():
        if not OBJECT_KEY.fullmatch(key) or not is_string_object(value):
            fail_value("Invalid object preference")
        if any(not _valid(name, setting) for name, setting in value.items()):
            fail_value("Invalid record view preference")


def recover_record_preferences(
    raw: object,
) -> tuple[dict[str, object], tuple[str, ...]]:
    """Read damaged stored preferences safely; never relax the write validator."""
    if not is_string_object(raw) or len(raw) > MAX_OBJECTS:
        return {}, ("records",)
    result: dict[str, object] = {}
    recovered: list[str] = []
    for key, value in raw.items():
        if not OBJECT_KEY.fullmatch(key) or not is_string_object(value):
            recovered.append("records")
            continue
        settings: dict[str, object] = {}
        for name, setting in value.items():
            if _valid(name, setting):
                settings[name] = setting
            else:
                recovered.append(f"records.{key}.{name}")
        result[key] = settings
    validate_record_preferences(result)
    return result, tuple(recovered)
