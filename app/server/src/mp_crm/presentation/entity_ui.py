"""Validate the existing named-schema ui.recordViews contract."""

from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING, cast

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.presentation.coloring import parse_coloring
from mp_crm.presentation.parsing import (
    COLOR,
    array,
    boolean,
    field_key,
    integer,
    mapping,
    text,
)
from mp_crm.presentation.specs import CalendarSpec, EntityUI, KanbanSpec, NavigationSpec
from mp_crm.records.errors import fail_definition
from mp_crm.records.field_catalogue import readable_fields

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.records.models import FieldDefinition, ObjectDefinition


_OPTION_KEY = re.compile(r"^[a-z][a-z0-9_]{0,62}$")


def _option_key(value: object) -> str:
    key = text(value, "enum option key", maximum=63)
    if not _OPTION_KEY.fullmatch(key):
        fail_definition("Invalid enum option key")
    return key


def _field(fields: Sequence[FieldDefinition], key: str) -> FieldDefinition:
    candidate = next((value for value in fields if value.key == key), None)
    if candidate is None or candidate.archived or candidate.storage != "column":
        fail_definition("View mapping requires an active stored field")
    if not selectable_view_field(candidate):
        fail_definition("Computed view drivers are not supported yet")
    return candidate


def selectable_view_field(field: FieldDefinition) -> bool:
    """Shared eligibility baseline for published mappings and editor choices."""
    return (
        not field.archived
        and field.storage == "column"
        and not field.computed
        and field.type not in {"lookup", "rollup"}
    )


def aggregate_supports(operation: str, result_type: str) -> bool:
    if result_type in {"relation", "relation_many", "lookup", "rollup"}:
        return False
    if operation == "count":
        return True
    numeric = {"integer", "decimal", "currency", "duration"}
    if operation in {"sum", "avg"}:
        return result_type in numeric
    return result_type in numeric | {
        "short_text",
        "long_text",
        "url",
        "email",
        "phone",
        "enum",
        "date",
        "datetime",
    }


def _column_options(
    value: dict[str, object], options: set[str]
) -> tuple[str, ...] | None:
    if "columnOptions" not in value:
        return None
    columns = tuple(
        text(item, "column option", maximum=63)
        for item in array(value["columnOptions"], "columnOptions", 1000)
    )
    if len(columns) != len(set(columns)) or not set(columns) <= options:
        fail_definition("Kanban columns must be distinct configured options")
    return columns


def validate_kanban_aggregate(
    fields: Sequence[FieldDefinition], key: str, operation: str
) -> None:
    target = next((field for field in fields if field.key == key), None)
    if (
        target is None
        or target.archived
        or target.storage not in {"column", "envelope"}
    ):
        fail_definition("Kanban aggregate requires an active stored field")
    # Derived result types are bound by CalculationCatalogue before publication.
    unresolved = target.type in {"lookup", "rollup"} and target.result_type is None
    if not unresolved and not aggregate_supports(operation, target.value_type):
        fail_definition("Field result type is incompatible with kanban aggregate")
    config = target.result_config if target.computed else target.config
    if (
        operation != "count"
        and target.value_type == "currency"
        and "currency" not in config
    ):
        fail_definition("Kanban currency aggregate requires one configured currency")


def parse_kanban(raw: object, fields: Sequence[FieldDefinition]) -> KanbanSpec | None:
    value = mapping(
        raw,
        {
            "enabled",
            "statusField",
            "createInOptions",
            "columnOptions",
            "aggregate",
            "colorColumns",
            "coloring",
        },
        "kanban",
    )
    if not boolean(value.get("enabled"), "kanban.enabled"):
        if set(value) != {"enabled"}:
            fail_definition("Disabled kanban has no settings")
        return None
    status = _field(fields, field_key(value.get("statusField")))
    if status.type != "enum":
        fail_definition("Kanban status requires an ordinary enum")
    options = {
        str(item["key"])
        for item in cast("list[dict[str, object]]", status.config.get("options", []))
    }
    create = tuple(
        _option_key(item)
        for item in array(value.get("createInOptions", []), "createInOptions", 100)
    )
    # Option identifiers may contain underscores unlike field keys.
    if len(create) != len(set(create)) or not set(create) <= options:
        fail_definition("Kanban creation columns must be distinct configured options")
    columns = _column_options(value, options)
    aggregate: str | None = None
    operation = "sum"
    if "aggregate" in value:
        rule = mapping(value["aggregate"], {"operation", "field"}, "kanban.aggregate")
        operation = text(rule.get("operation"), "kanban aggregate operation")
        if operation not in {"sum", "avg", "min", "max", "count"}:
            fail_definition("Unsupported kanban aggregate operation")
        key = field_key(rule.get("field"))
        validate_kanban_aggregate(fields, key, operation)
        aggregate = key
    return KanbanSpec(
        status.key,
        create,
        aggregate,
        boolean(value.get("colorColumns", False), "kanban.colorColumns"),
        parse_coloring(value.get("coloring"), fields),
        operation,
        columns,
    )


def _validate_calendar_fields(
    start: FieldDefinition, mapped: dict[str, FieldDefinition], *, point: bool
) -> None:
    if start.type not in {"date", "datetime"}:
        fail_definition("Calendar start must be date or datetime")
    if "colorField" in mapped and mapped["colorField"].type != "enum":
        fail_definition("Calendar color must use enum type")
    if point:
        if start.type != "datetime" or any(
            key in mapped for key in ("endField", "durationField", "allDayField")
        ):
            fail_definition("Calendar point requires a single datetime field")
        return
    _validate_calendar_interval(start, mapped)


def _validate_calendar_interval(
    start: FieldDefinition, mapped: dict[str, FieldDefinition]
) -> None:
    end, duration = mapped.get("endField"), mapped.get("durationField")
    if end is not None and (end.type != start.type or end.key == start.key):
        fail_definition("Calendar end must be distinct and match start type")
    if start.type == "date":
        if end is None or duration is not None or "allDayField" in mapped:
            fail_definition(
                "Date calendar requires date end and no duration/all-day mapping"
            )
    elif end is None and duration is None:
        fail_definition("Datetime calendar requires end or duration")
    if duration is not None and duration.type != "duration":
        fail_definition("Calendar duration must use duration type")
    if "allDayField" in mapped and mapped["allDayField"].type != "boolean":
        fail_definition("Calendar all-day must use boolean type")


def parse_calendar(
    raw: object, fields: Sequence[FieldDefinition]
) -> CalendarSpec | None:
    value = mapping(
        raw,
        {
            "enabled",
            "defaultView",
            "startField",
            "endField",
            "durationField",
            "allDayField",
            "colorField",
            "coloring",
            "startHour",
            "endHour",
            "point",
            "cardFields",
        },
        "calendar",
    )
    if not boolean(value.get("enabled"), "calendar.enabled"):
        if set(value) != {"enabled"}:
            fail_definition("Disabled calendar has no settings")
        return None
    start = _field(fields, field_key(value.get("startField")))
    mapped = {
        key: _field(fields, field_key(value[key]))
        for key in ("endField", "durationField", "allDayField", "colorField")
        if key in value
    }
    point = boolean(value.get("point", False), "calendar.point")
    _validate_calendar_fields(start, mapped, point=point)
    end, duration = mapped.get("endField"), mapped.get("durationField")
    default = text(value.get("defaultView", "week"), "default calendar view")
    if default not in {"week", "month", "day", "list"}:
        fail_definition("Unsupported default calendar view")
    start_hour = integer(value.get("startHour", 8), "startHour", 0, 23)
    end_hour = integer(value.get("endHour", 24), "endHour", 1, 24)
    if start_hour >= end_hour:
        fail_definition("Calendar hours require startHour < endHour")
    card_fields = tuple(
        field_key(key) for key in array(value.get("cardFields", []), "cardFields", 30)
    )
    available = {
        field.key
        for field in fields
        if not field.archived
        and field.presentation_list
        and field.type not in {"relation", "relation_many"}
    }
    if len(card_fields) != len(set(card_fields)) or not available.issuperset(
        card_fields
    ):
        fail_definition("Calendar cards require distinct display fields")
    return CalendarSpec(
        start.key,
        end.key if end else None,
        duration.key if duration else None,
        mapped["allDayField"].key if "allDayField" in mapped else None,
        mapped["colorField"].key if "colorField" in mapped else None,
        default,
        parse_coloring(value.get("coloring"), fields),
        start_hour,
        end_hour,
        point,
        card_fields,
    )


def parse_ui(raw: object, fields: Sequence[FieldDefinition]) -> EntityUI:
    if raw is None:
        return EntityUI()
    value = mapping(
        raw,
        {
            "recordOpenMode",
            "recordOpening",
            "icon",
            "color",
            "navigation",
            "recordViews",
            "tasksEnabled",
            "taskDeadlineField",
            "bookingEnabled",
            "schedule",
            "globalCalendar",
        },
        "ui",
    )
    mode = text(value.get("recordOpenMode", "page"), "recordOpenMode")
    if mode not in {"page", "side_panel"}:
        fail_definition("Unsupported recordOpenMode")
    icon = text(value.get("icon", "database"), "icon", maximum=80)
    if any(
        character
        not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-"
        for character in icon
    ):
        fail_definition("Icon must be an identifier, not executable markup")
    color = text(value.get("color", "#18181b"), "color", maximum=7)
    if not COLOR.fullmatch(color):
        fail_definition("Invalid UI color")
    nav = mapping(
        value.get("navigation", {}), {"visible", "folder", "order"}, "navigation"
    )
    navigation = NavigationSpec(
        boolean(nav.get("visible", True), "visible"),
        text(nav.get("folder", ""), "folder", minimum=0),
        integer(nav.get("order", 100), "order", 0, 10000),
    )
    views = mapping(
        value.get("recordViews", {}), {"table", "kanban", "calendar"}, "recordViews"
    )
    table = mapping(
        views.get("table", {"enabled": True}), {"enabled", "coloring"}, "table"
    )
    if table.get("enabled", True) is not True:
        fail_definition("Table is always enabled")
    calendar = parse_calendar(views.get("calendar", {"enabled": False}), fields)
    schedule = None
    deadline_managed = False
    schedule_fields = set(calendar.temporal_fields if calendar else ())
    if "schedule" in value:
        group = mapping(
            value["schedule"],
            {"mapping", "archived", "managed", "standalone", "deadlineManaged"},
            "schedule",
        )
        boolean(group.get("managed"), "schedule.managed")
        boolean(group.get("standalone"), "schedule.standalone")
        deadline_managed = boolean(
            group.get("deadlineManaged", False), "schedule.deadlineManaged"
        )
        schedule_mapping = group.get("mapping")
        if not boolean(group.get("archived"), "schedule.archived"):
            schedule = parse_calendar(schedule_mapping, fields)
        if is_string_object(schedule_mapping):
            schedule_fields.update(
                key
                for role in ("startField", "endField", "durationField", "allDayField")
                if isinstance(key := schedule_mapping.get(role), str)
            )
    deadline = (
        field_key(value["taskDeadlineField"]) if "taskDeadlineField" in value else None
    )
    if (deadline_managed and not deadline) or (
        deadline
        and not any(
            field.key == deadline and field.type == "datetime" and not field.computed
            for field in fields
        )
    ):
        fail_definition("Choose an existing datetime field for the schedule deadline")
    return EntityUI(
        mode,
        icon,
        color.lower(),
        navigation,
        parse_kanban(views.get("kanban", {"enabled": False}), fields),
        calendar,
        parse_coloring(table.get("coloring"), fields),
        boolean(value.get("tasksEnabled", False), "tasksEnabled"),
        schedule,
        boolean(value["globalCalendar"], "globalCalendar")
        if "globalCalendar" in value
        else None,
        deadline,
        boolean(value.get("bookingEnabled", False), "bookingEnabled"),
        frozenset(schedule_fields | ({deadline} if deadline else set())),
        _record_opening(value.get("recordOpening", {})),
    )


def _record_opening(raw: object) -> dict[str, dict[str, str]]:
    contexts = {
        "table",
        "kanban",
        "calendar",
        "relation",
        "relatedView",
        "taskList",
        "search",
        "notification",
        "direct",
    }
    modes = {"standard_drawer", "full_drawer", "standard_modal", "full_modal"}
    value = mapping(raw, contexts, "recordOpening")
    result: dict[str, dict[str, str]] = {}
    for context, raw_modes in value.items():
        configured = mapping(raw_modes, {"view", "create"}, f"recordOpening.{context}")
        result[context] = {}
        for operation, raw_mode in configured.items():
            mode = text(raw_mode, "record opening mode")
            if mode not in modes:
                fail_definition("Unsupported record opening mode")
            result[context][operation] = mode
    return result


def entity_ui(definition: ObjectDefinition) -> EntityUI:
    return parse_ui(
        json.loads(definition.snapshot).get("ui"), readable_fields(definition)
    )


def task_context_enabled(definition: ObjectDefinition) -> bool:
    return not definition.archived and entity_ui(definition).tasks_enabled
