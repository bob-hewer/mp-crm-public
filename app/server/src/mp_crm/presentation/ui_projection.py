"""Metadata-only visibility of available record views; no hidden driver hints."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.presentation.entity_ui import entity_ui

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.presentation.specs import KanbanSpec


def _kanban_ui(kanban: KanbanSpec, decision: RecordDecision) -> dict[str, object]:
    value: dict[str, object] = {
        "enabled": True,
        "statusField": kanban.status_field,
        "createInOptions": list(kanban.create_in),
        "colorColumns": kanban.color_columns,
    }
    if kanban.column_options is not None:
        value["columnOptions"] = list(kanban.column_options)
    if kanban.aggregate_field and decision.query_field_readable(kanban.aggregate_field):
        value["aggregate"] = {
            "operation": kanban.aggregate_operation,
            "field": kanban.aggregate_field,
        }
    if (
        kanban.coloring
        and kanban.coloring.field
        and decision.field_readable(kanban.coloring.field)
    ):
        value["coloring"] = {"mode": "field", "field": kanban.coloring.field}
    return value


def public_ui(decision: RecordDecision) -> dict[str, object]:
    definition = decision.definition
    ui = entity_ui(definition)
    grouped = definition.persistence == "physical" and not definition.service_managed
    views: dict[str, object] = {
        "table": {"enabled": True},
        "kanban": {"enabled": False},
        "calendar": {"enabled": False},
    }
    kanban = ui.kanban
    if kanban and decision.field_readable(kanban.status_field):
        views["kanban"] = _kanban_ui(kanban, decision)
    schedule = None
    schedule_spec = ui.schedule
    if grouped:
        schedule_spec = (ui.schedule or ui.calendar) if ui.calendar else None
    for kind, calendar in (
        ("calendar", ui.calendar),
        ("schedule", schedule_spec),
    ):
        if calendar is None:
            continue
        drivers = {
            "startField": calendar.start_field,
            "endField": calendar.end_field,
            "durationField": calendar.duration_field,
            "allDayField": calendar.all_day_field,
        }
        if all(key is None or decision.field_readable(key) for key in drivers.values()):
            value: dict[str, object] = {
                "enabled": True,
                "defaultView": calendar.default_view,
                "startHour": calendar.start_hour,
                "endHour": calendar.end_hour,
                **{key: field for key, field in drivers.items() if field is not None},
            }
            if calendar.color_field and decision.field_readable(calendar.color_field):
                value["colorField"] = calendar.color_field
            if calendar.point:
                value["point"] = True
            if kind == "calendar":
                if calendar.card_fields:
                    value["cardFields"] = [
                        key
                        for key in calendar.card_fields
                        if decision.field_readable(key)
                    ]
                views["calendar"] = value
            else:
                schedule = value
    return {
        "recordOpenMode": ui.open_mode,
        "recordOpening": ui.record_opening,
        "icon": ui.icon,
        "color": ui.color,
        **({"bookingEnabled": True} if ui.booking_enabled else {}),
        **({"tasksEnabled": True} if ui.tasks_enabled else {}),
        **(
            {"taskDeadlineField": ui.task_deadline_field}
            if ui.task_deadline_field
            and (not grouped or schedule)
            and decision.field_readable(ui.task_deadline_field)
            else {}
        ),
        **({"schedule": schedule} if schedule else {}),
        **(
            {"globalCalendar": ui.global_calendar}
            if ui.global_calendar is not None
            else {}
        ),
        "recordViews": views,
    }
