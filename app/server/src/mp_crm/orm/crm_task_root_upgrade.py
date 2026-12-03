"""Upgrade installed CRM schedules and assign outcomes to existing tasks."""

import json
from copy import deepcopy
from dataclasses import dataclass
from typing import cast
from uuid import UUID

from sqlalchemy import case, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncConnection

from mp_crm.core.configuration.lifecycle import remove_field_resources
from mp_crm.core.configuration.schedules import (
    drop_schedule_field_sources,
    managed_schedule_drivers,
)
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.options.models import Catalog
from mp_crm.options.sources import parse_catalogs
from mp_crm.orm.configuration.removals import empty_schedule_field_ids
from mp_crm.orm.configuration.tables import resources
from mp_crm.orm.pipelines import configuration
from mp_crm.orm.presentation.layout_publication import stored_layouts
from mp_crm.pipelines.models import stored_configuration
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.records.crm_task_root import with_calendar_deadline, with_root_schedule
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.registry import Registry
from mp_crm.records.storage import crm_task_root_backfill, record_table, task_boards
from mp_crm.records.task_boards import TaskBoard


@dataclass(frozen=True, slots=True)
class EmptySchedule:
    definition: ObjectDefinition
    keys: set[str]
    ids: frozenset[UUID]


@dataclass(frozen=True, slots=True)
class ScheduleRetirement:
    hidden: ObjectDefinition
    archived: ObjectDefinition | None
    empty: EmptySchedule | None


def _hide_schedule(raw: dict[str, object]) -> dict[str, object]:
    source = deepcopy(raw)
    ui = cast("dict[str, object]", source["ui"])
    group = cast("dict[str, object]", ui["schedule"])
    group.update(archived=True, standalone=False)
    ui["globalCalendar"] = False
    return source


async def _unused_schedule(
    connection: AsyncConnection,
    applied: ObjectDefinition,
    source: dict[str, object],
    catalogs: tuple[Catalog, ...],
) -> EmptySchedule | None:
    ui = cast("dict[str, object]", source["ui"])
    group = cast("dict[str, object]", ui["schedule"])
    kinds = dict(managed_schedule_drivers(ui, group).values())
    fields = {field.key: field for field in applied.fields}
    if (
        not kinds
        or not kinds.keys() <= fields.keys()
        or any(
            fields[key].type != kind
            or fields[key].storage != "column"
            or fields[key].computed
            for key, kind in kinds.items()
        )
    ):
        return None
    ids = await empty_schedule_field_ids(connection, applied, frozenset(kinds))
    if not ids:
        return None
    drop_schedule_field_sources(
        ui, group, cast("dict[str, dict[str, object]]", source["fields"]), kinds
    )
    try:
        definition = parse_definition(source, option_catalogs=catalogs)
    except DefinitionError:
        return None
    return EmptySchedule(definition, set(kinds), ids)


async def _retire_schedule(
    connection: AsyncConnection,
    applied: ObjectDefinition,
    raw: dict[str, object],
    catalogs: tuple[Catalog, ...],
) -> ScheduleRetirement:
    source = _hide_schedule(raw)
    hidden = parse_definition(source, option_catalogs=catalogs)
    empty = await _unused_schedule(connection, applied, deepcopy(source), catalogs)
    ui = cast("dict[str, object]", source["ui"])
    group = cast("dict[str, object]", ui["schedule"])
    fields = cast("dict[str, dict[str, object]]", source["fields"])
    for key, _ in managed_schedule_drivers(ui, group).values():
        fields[key]["archived"] = True
    try:
        archived = parse_definition(source, option_catalogs=catalogs)
    except DefinitionError:
        archived = None
    return ScheduleRetirement(hidden, archived, empty)


async def schedule_cleanup_resources(
    connection: AsyncConnection, definitions: tuple[ObjectDefinition, ...]
) -> dict[str, object]:
    documents = await stored_layouts(connection, definitions)
    translations = await connection.scalar(select(resources.c.translations_json))
    return {
        "layouts": [item.payload() for item in documents.values()],
        "translations": json.loads(translations or "{}"),
    }


def clean_schedule_resources(
    original: dict[str, object], retired: dict[str, set[str]]
) -> dict[str, object]:
    value = deepcopy(original)
    remove_field_resources(value, retired)
    return value


async def existing_schedule_models(
    connection: AsyncConnection, installed: dict[str, ObjectDefinition]
) -> tuple[list[ObjectDefinition], list[ScheduleRetirement]]:
    settings = {
        key: entity_ui(definition)
        for key, definition in installed.items()
        if definition.persistence == "physical"
        and not definition.service_managed
        and not definition.archived
    }
    calendars = {key for key, ui in settings.items() if ui.calendar}
    stale = {key for key, ui in settings.items() if ui.schedule and not ui.calendar}
    root_candidates = {key for key, ui in settings.items() if ui.tasks_enabled}
    roots = (
        {
            key
            for key, raw in await connection.execute(
                select(configuration.c.object_key, configuration.c.definition).where(
                    configuration.c.object_key.in_(root_candidates)
                )
            )
            if stored_configuration(raw).enabled
        }
        if root_candidates
        else set[str]()
    )
    if not (calendars or roots or stale):
        return [], []
    catalogs = await connection.scalar(select(resources.c.catalogs_json))
    option_catalogs = parse_catalogs(json.loads(catalogs or "[]"))
    result: list[ObjectDefinition] = []
    retired: list[ScheduleRetirement] = []
    for key in sorted(calendars | roots | stale):
        raw: object = json.loads(installed[key].snapshot)
        if not is_string_object(raw):
            continue
        before = raw
        if key in roots:
            raw = with_root_schedule(raw)
            ui = settings[key]
            if not ui.schedule or not ui.task_deadline_field:
                await connection.execute(
                    insert(crm_task_root_backfill)
                    .values(object_key=key)
                    .on_conflict_do_nothing()
                )
        elif key in stale:
            retired.append(
                await _retire_schedule(connection, installed[key], raw, option_catalogs)
            )
            continue
        normalized = with_calendar_deadline(raw)
        if normalized == before:
            continue
        result.append(parse_definition(normalized, option_catalogs=option_catalogs))
    return result, retired


async def upgrade_task_outcomes(
    connection: AsyncConnection, definition: ObjectDefinition
) -> None:
    table = record_table(definition)
    await connection.execute(
        update(table).values(
            taskOutcome=case(
                (table.c.workflowStatus == "cancelled", "failure"),
                (table.c.completed.is_(True), "success"),
                else_="open",
            )
        )
    )
    for raw in await connection.scalars(select(task_boards.c.definition)):
        board = TaskBoard.model_validate(raw)
        failed = [str(stage.id) for stage in board.stages if stage.role == "failure"]
        if failed:
            await connection.execute(
                update(table)
                .where(table.c.boardId == str(board.id), table.c.stageId.in_(failed))
                .values(taskOutcome="failure")
            )


async def migrate_installed_task_outcomes(
    connection: AsyncConnection,
    old: ObjectDefinition | None,
    changed: list[ObjectDefinition],
    registry: Registry,
) -> None:
    if old is None or any(field.key == "taskOutcome" for field in old.fields):
        return
    if any(
        item.key == "Task" and any(field.key == "taskOutcome" for field in item.fields)
        for item in changed
    ):
        await upgrade_task_outcomes(connection, await registry.get(connection, "Task"))
