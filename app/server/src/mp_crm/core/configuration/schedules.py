"""Retire empty, generated calendar storage in the configuration transaction."""

from typing import cast
from uuid import UUID

from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.lifecycle import remove_field_resources
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.crm_task_root import SCHEDULE_DRIVERS


def _schedule(ui: object) -> dict[str, object] | None:
    group = ui.get("schedule") if is_string_object(ui) else None
    return group if is_string_object(group) else None


def managed_schedule_drivers(
    ui: dict[str, object], group: dict[str, object]
) -> dict[str, tuple[str, str]]:
    spec = group.get("mapping")
    if not is_string_object(spec):
        return {}
    fields = {
        role: (key, kind)
        for role, _, kind in SCHEDULE_DRIVERS
        if group.get("managed") is True and isinstance(key := spec.get(role), str)
    }
    deadline = ui.get("taskDeadlineField")
    if group.get("deadlineManaged") is True and isinstance(deadline, str):
        fields["taskDeadlineField"] = (deadline, "datetime")
    return fields


def drop_schedule_field_sources(
    ui: dict[str, object],
    group: dict[str, object],
    fields: dict[str, dict[str, object]],
    drivers: dict[str, str],
) -> None:
    for key in drivers:
        del fields[key]
    if group.get("deadlineManaged") is True:
        del ui["taskDeadlineField"]
        del group["deadlineManaged"]
    if group.get("managed") is True:
        del ui["schedule"]


async def prune_unused_schedules(
    repository: IConfigurationRepository,
    current: ConfigurationBundle,
    candidate: ConfigurationBundle,
) -> tuple[ConfigurationBundle, frozenset[UUID]]:
    value = candidate.payload()
    previous = {
        str(item["key"]): item.get("ui")
        for item in cast("list[dict[str, object]]", current.payload()["entities"])
    }
    definitions = {item.key: item for item in current.definitions}
    removed: dict[str, set[str]] = {}
    ids: set[UUID] = set()
    for item in cast("list[dict[str, object]]", value["entities"]):
        ui = item.get("ui")
        group = _schedule(ui)
        if (
            item.get("serviceManaged")
            or item.get("persistence") != "physical"
            or not is_string_object(ui)
            or not group
            or group.get("archived") is not True
        ):
            continue
        object_key = str(item["key"])
        before_ui = previous.get(object_key)
        before = _schedule(before_ui)
        if before and before.get("archived") is True:
            continue
        fields = cast("dict[str, dict[str, object]]", item["fields"])
        roles = managed_schedule_drivers(ui, group)
        drivers = dict(roles.values())
        if not drivers or any(
            fields.get(key, {}).get("archived") is not True
            or fields[key].get("type") != kind
            for key, kind in drivers.items()
        ):
            continue
        definition = definitions.get(object_key)
        applied = (
            [field for field in definition.fields if field.key in drivers]
            if definition
            else []
        )
        if applied and (
            not before
            or not is_string_object(before_ui)
            or managed_schedule_drivers(before_ui, before) != roles
            or any(
                field.storage != "column" or field.type != drivers[field.key]
                for field in applied
            )
        ):
            continue
        empty_fields = (
            await repository.empty_schedule_field_ids(
                object_key, frozenset(field.key for field in applied)
            )
            if applied
            else frozenset[UUID]()
        )
        if empty_fields is None:
            continue
        ids.update(empty_fields)
        drop_schedule_field_sources(ui, group, fields, drivers)
        removed[object_key] = set(drivers)
    if not removed:
        return candidate, frozenset()
    remove_field_resources(value, removed)
    return ConfigurationBundle.parse(value), frozenset(ids)
