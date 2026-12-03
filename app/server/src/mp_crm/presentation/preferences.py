"""Typed private UI preferences; not a second user/profile entity."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import time
from typing import cast

from mp_crm.presentation.analytics import validate_dashboard
from mp_crm.presentation.calendar_values import timezone_name
from mp_crm.presentation.global_calendar_preferences import (
    validate_global_calendar,
    validate_task_calendar,
)
from mp_crm.presentation.notification_preferences import validate_notifications
from mp_crm.presentation.parsing import COLOR
from mp_crm.presentation.record_preferences import (
    recover_record_preferences,
    validate_record_preferences,
)
from mp_crm.records.errors import RecordError, fail_value

DEFAULTS: dict[str, object] = {
    "theme": "system",
    "accentColor": "#2563eb",
    "density": "comfortable",
    "kanbanColumnWidth": 300,
    "language": "ru",
    "timeZone": "UTC",
    "taskDayStart": "09:00",
    "sidebarCollapsed": False,
    "interfaceMode": "auto",
    "cardWidths": {"standard": 640, "full": 1280},
    "sidebarFolders": {},
    "records": {},
    "calendar": {
        "objects": [],
        "defaultView": "week",
        "startHour": 8,
        "endHour": 24,
        "colorByObject": True,
    },
}
OPTIONAL_PREFERENCE_KEYS = frozenset({"dashboard", "taskCalendar", "notifications"})
KANBAN_COLUMN_WIDTHS = range(240, 481, 20)
_LANGUAGE = re.compile(r"^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$")
_DAY_START = re.compile(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]")
MAX_SIDEBAR_FOLDER_ID_LENGTH = 128


@dataclass(frozen=True, slots=True)
class PreferenceState:
    version: int
    values: dict[str, object]
    recovered: tuple[str, ...] = ()
    prepared: bool = field(default=False, compare=False, repr=False)


def prepare_preferences(state: PreferenceState) -> PreferenceState:
    """Normalize persisted state at its publication boundary, preserving recovery."""
    records, recovered = recover_record_preferences(state.values.get("records", {}))
    source = state.values | {"records": records}
    if "dashboard" in source:
        try:
            validate_dashboard(source["dashboard"])
        except RecordError:
            source.pop("dashboard")
            recovered = (*recovered, "dashboard")
    values = validate_preferences(source)
    return PreferenceState(state.version, values, recovered, prepared=True)


def validate_preferences(raw: dict[str, object]) -> dict[str, object]:
    if set(raw) - (set(DEFAULTS) | OPTIONAL_PREFERENCE_KEYS):
        fail_value("Unknown UI preference")
    values = DEFAULTS | raw
    if values["theme"] not in ("system", "light", "dark"):
        fail_value("Invalid theme")
    if values["density"] not in ("comfortable", "compact"):
        fail_value("Invalid density")
    width = values["kanbanColumnWidth"]
    if type(width) is not int or width not in KANBAN_COLUMN_WIDTHS:
        fail_value("Invalid kanban column width")
    color = values["accentColor"]
    if not isinstance(color, str) or not COLOR.fullmatch(color):
        fail_value("Invalid accent color")
    values["accentColor"] = color.lower()
    language = values["language"]
    if not isinstance(language, str) or not _LANGUAGE.fullmatch(language):
        fail_value("Invalid language code")
    zone = values["timeZone"]
    if not isinstance(zone, str):
        fail_value("timeZone must be a name")
    timezone_name(zone)
    task_day_start(values)
    _validate_card_preferences(values)
    _validate_sidebar(values)
    if "notifications" in values:
        validate_notifications(values["notifications"])
    validate_record_preferences(values["records"])
    if "dashboard" in values:
        validate_dashboard(values["dashboard"])
    validate_global_calendar(values["calendar"])
    validate_task_calendar(values.get("taskCalendar", {}))
    return values


def _validate_card_preferences(values: dict[str, object]) -> None:
    if values["interfaceMode"] not in ("auto", "desktop", "mobile"):
        fail_value("Invalid interface mode")
    raw_widths = values["cardWidths"]
    if not isinstance(raw_widths, dict):
        fail_value("cardWidths must specify standard and full widths")
    widths = cast("dict[object, object]", raw_widths)
    if set(widths) != {"standard", "full"}:
        fail_value("cardWidths must specify standard and full widths")
    for key, minimum, maximum in (("standard", 640, 4096), ("full", 1280, 8192)):
        value = widths[key]
        if type(value) is not int or not minimum <= value <= maximum:
            fail_value("Invalid record card width")


def task_day_start(values: dict[str, object]) -> time:
    raw = values.get("taskDayStart", DEFAULTS["taskDayStart"])
    if not isinstance(raw, str) or not _DAY_START.fullmatch(raw):
        fail_value("Task day start must be a local time in HH:MM format")
    return time.fromisoformat(raw)


def _validate_sidebar(values: dict[str, object]) -> None:
    if not isinstance(values["sidebarCollapsed"], bool):
        fail_value("sidebarCollapsed must be boolean")
    folders = values["sidebarFolders"]
    if not isinstance(folders, dict) or any(
        not isinstance(key, str)
        or len(key) > MAX_SIDEBAR_FOLDER_ID_LENGTH
        or not isinstance(is_open, bool)
        for key, is_open in cast("dict[object, object]", folders).items()
    ):
        fail_value("sidebarFolders must map folder ids to booleans")
