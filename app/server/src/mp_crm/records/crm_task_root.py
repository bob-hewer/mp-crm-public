"""Managed deadline fields for CRM calendars and root task schedules."""

from copy import deepcopy

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.errors import fail_definition

SCHEDULE_DRIVERS = (
    ("startField", "scheduleStart", "datetime"),
    ("endField", "scheduleEnd", "datetime"),
    ("allDayField", "scheduleAllDay", "boolean"),
    ("durationField", "scheduleDuration", "duration"),
)


def schedule_field_label_keys(raw: dict[str, object]) -> dict[str, str]:
    """Default captions follow configured roles, never field-name guesses."""
    ui = raw.get("ui")
    if (
        raw.get("persistence", "physical") != "physical"
        or raw.get("serviceManaged") is True
        or not is_string_object(ui)
    ):
        return {}
    group = ui.get("schedule")
    mapping = group.get("mapping") if is_string_object(group) else _calendar(ui)
    labels = (
        {
            key: base
            for role, base, _ in SCHEDULE_DRIVERS
            if isinstance(key := mapping.get(role), str)
        }
        if is_string_object(mapping)
        else {}
    )
    deadline = ui.get("taskDeadlineField")
    if isinstance(deadline, str):
        labels[deadline] = "scheduleDeadline"
    return labels


def _new_field(fields: dict[str, object], base: str, kind: str) -> str:
    key = base
    number = 2
    while key in fields:
        key = f"{base}{number}"
        number += 1
    fields[key] = {"type": kind} | (
        {"defaultValue": False} if kind == "boolean" else {}
    )
    return key


def _calendar(ui: dict[str, object]) -> dict[str, object] | None:
    views = ui.get("recordViews")
    calendar = views.get("calendar") if is_string_object(views) else None
    if is_string_object(calendar) and calendar.get("enabled") is True:
        return calendar
    return None


def _deadline(
    fields: dict[str, object],
    ui: dict[str, object],
    group: dict[str, object],
    *,
    archived: bool = False,
) -> None:
    if ui.get("taskDeadlineField") is None and not archived:
        ui["taskDeadlineField"] = _new_field(fields, "scheduleDeadline", "datetime")
        group["deadlineManaged"] = True
    key = ui.get("taskDeadlineField")
    if (
        group.get("deadlineManaged") is True
        and isinstance(key, str)
        and is_string_object(field := fields.get(key))
    ):
        if archived:
            field["archived"] = True
        else:
            field.pop("archived", None)


def with_calendar_deadline(raw: dict[str, object]) -> dict[str, object]:
    ui = raw.get("ui")
    if (
        raw.get("persistence", "physical") != "physical"
        or raw.get("serviceManaged") is True
        or raw.get("deleted") is True
        or raw.get("archived") is True
        or not is_string_object(ui)
    ):
        return raw
    calendar = _calendar(ui)
    group = ui.get("schedule")
    managed_deadline = is_string_object(group) and group.get("deadlineManaged") is True
    if not calendar and not managed_deadline:
        return raw
    source = deepcopy(raw)
    ui, fields = source.get("ui"), source.get("fields")
    if not is_string_object(ui) or not is_string_object(fields):
        return raw
    group = ui.get("schedule")
    if "schedule" not in ui and calendar:
        group = {
            "mapping": deepcopy(calendar),
            "managed": False,
            "archived": False,
            "standalone": False,
        }
        ui["schedule"] = group
    if is_string_object(group):
        previous = group.get("mapping")
        mapping = previous if is_string_object(previous) else {}
        if calendar and (
            group.get("archived") is True or mapping.get("enabled") is not True
        ):
            if any(
                mapping.get(role) != calendar.get(role)
                for role, _, _ in SCHEDULE_DRIVERS
            ):
                group["managed"] = False
            group.update(mapping=deepcopy(calendar), archived=False)
        _deadline(fields, ui, group, archived=group.get("archived") is True)
    return source


def with_root_schedule(raw: dict[str, object]) -> dict[str, object]:
    source = deepcopy(raw)
    ui = source.get("ui")
    if not is_string_object(ui) or ui.get("tasksEnabled") is not True:
        return source
    fields = source.get("fields")
    if not is_string_object(fields):
        fail_definition("A task schedule requires ordinary object fields")
    group = ui.get("schedule")
    calendar = _calendar(ui)
    if not is_string_object(group):
        group = dict[str, object](
            mapping=deepcopy(calendar) if calendar else {"enabled": True},
            managed=calendar is None,
            archived=False,
            standalone=True,
        )
        ui["schedule"] = group
    mapping = group.get("mapping")
    if not is_string_object(mapping):
        fail_definition("Invalid task schedule mapping")
    group.update(archived=False, standalone=True)
    mapping["enabled"] = True
    mapping.pop("point", None)
    start_key = mapping.get("startField")
    start = fields.get(start_key) if isinstance(start_key, str) else None
    drivers = (
        (
            ("startField", "scheduleStart", "date"),
            ("endField", "scheduleEnd", "date"),
        )
        if is_string_object(start) and start.get("type") == "date"
        else SCHEDULE_DRIVERS
    )
    for role, base, kind in drivers:
        key = mapping.get(role)
        if not isinstance(key, str):
            mapping[role] = _new_field(fields, base, kind)
        elif group.get("managed") and is_string_object(field := fields.get(key)):
            field.pop("archived", None)
    _deadline(fields, ui, group)
    views = ui.setdefault("recordViews", {})
    if not is_string_object(views):
        fail_definition("Invalid record views for a task schedule")
    calendar_view = {
        **(calendar or mapping),
        **{role: mapping[role] for role, _, _ in drivers},
    }
    calendar_view.pop("point", None)
    views["calendar"] = calendar_view
    if calendar is None:
        ui.setdefault("globalCalendar", False)
    return source


def _active_owner(resource: object) -> bool:
    config = resource.get("configuration") if is_string_object(resource) else None
    models = config.get("pipelines") if is_string_object(config) else None
    return is_object_array(models) and any(
        is_string_object(model) and model.get("active", True) is True
        for model in models
    )


def schedule_candidate(document: object) -> object:
    if not is_string_object(document) or not is_object_array(
        entities := document.get("entities")
    ):
        return document
    pipelines = document.get("pipelines")
    keys = {
        p.get("objectKey")
        for p in (pipelines if is_object_array(pipelines) else ())
        if is_string_object(p)
        and isinstance(p.get("objectKey"), str)
        and _active_owner(p)
    }
    updated = [
        with_calendar_deadline(
            with_root_schedule(item) if item.get("key") in keys else item
        )
        if is_string_object(item)
        else item
        for item in entities
    ]
    return {**document, "entities": updated} if updated != entities else document
