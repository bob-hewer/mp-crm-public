"""Bounded global calendar selection in the existing private preference resource."""

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.presentation.parsing import OBJECT_KEY
from mp_crm.presentation.record_preferences import (
    MAX_ALL_DAY,
    MAX_FIELD_LENGTH,
    MAX_OBJECTS,
    MIN_ALL_DAY,
)
from mp_crm.records.errors import fail_value

HOURS_PER_DAY = 24


def validate_global_calendar(raw: object) -> None:
    if not is_string_object(raw) or set(raw) - {
        "objects",
        "defaultView",
        "startHour",
        "endHour",
        "colorByObject",
        "allDayHeight",
    }:
        fail_value("Invalid global calendar preferences")
    _display(raw)
    if type(raw.get("colorByObject", True)) is not bool:
        fail_value("Invalid global calendar coloring")
    _objects(raw.get("objects", []))


def validate_task_calendar(raw: object) -> None:
    if not is_string_object(raw) or set(raw) - {
        "startHour",
        "endHour",
        "allDayHeight",
        "colorBy",
        "dailyDigest",
    }:
        fail_value("Invalid task calendar preferences")
    _display(raw, start_default=0)
    if raw.get("colorBy", "priority") not in ("tag", "list", "priority"):
        fail_value("Invalid task calendar coloring")
    if type(raw.get("dailyDigest", False)) is not bool:
        fail_value("Invalid task digest preference")


def _display(raw: dict[str, object], *, start_default: int = 8) -> None:
    if raw.get("defaultView", "week") not in ("week", "month", "day", "list"):
        fail_value("Invalid global calendar view")
    start, end = raw.get("startHour", start_default), raw.get("endHour", 24)
    if (
        type(start) is not int
        or type(end) is not int
        or not 0 <= start < end <= HOURS_PER_DAY
    ):
        fail_value("Invalid global calendar hours")
    if "allDayHeight" in raw:
        height = raw["allDayHeight"]
        if type(height) is not int or not MIN_ALL_DAY <= height <= MAX_ALL_DAY:
            fail_value("Invalid global calendar all-day height")


def _objects(objects: object) -> None:
    if not is_object_array(objects) or len(objects) > MAX_OBJECTS:
        fail_value("Invalid global calendar objects")
    seen: set[str] = set()
    for item in objects:
        if not is_string_object(item) or set(item) - {"objectKey", "mapping"}:
            fail_value("Invalid global calendar source")
        key = item.get("objectKey")
        if not isinstance(key, str) or not OBJECT_KEY.fullmatch(key) or key in seen:
            fail_value("Invalid global calendar object")
        seen.add(key)
        if "mapping" in item:
            _mapping(item["mapping"])


def _mapping(raw: object) -> None:
    fields = {"startField", "endField", "durationField", "allDayField", "colorField"}
    if not is_string_object(raw) or set(raw) - fields - {
        "enabled",
        "defaultView",
        "startHour",
        "endHour",
    }:
        fail_value("Invalid global calendar mapping")
    if raw.get("enabled") is not True or "startField" not in raw:
        fail_value("Global calendar mapping requires a start field")
    if not raw.get("endField") and not raw.get("durationField"):
        fail_value("Global calendar mapping requires end or duration")
    for key in fields & set(raw):
        value = raw[key]
        if not isinstance(value, str) or not 0 < len(value) <= MAX_FIELD_LENGTH:
            fail_value("Invalid global calendar mapped field")
    validate_global_calendar(
        {key: value for key, value in raw.items() if key not in fields | {"enabled"}}
    )
