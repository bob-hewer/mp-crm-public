"""Load the active Task forest and persist schedule consequences in the source UoW."""

from __future__ import annotations

from itertools import batched
from typing import TYPE_CHECKING
from uuid import UUID
from zoneinfo import ZoneInfo

from sqlalchemy import case, func, or_, select, union_all

from mp_crm.orm.calculations.materializer import (
    MaterializedChange,
    lock_materialized_records,
    persist_materialized,
)
from mp_crm.orm.task_boards import read_task_types
from mp_crm.orm.task_locations import task_location_columns
from mp_crm.records.errors import fail_conflict
from mp_crm.records.storage import identity_table, task_board_lists, task_boards
from mp_crm.records.task_boards import TaskBoard
from mp_crm.records.task_deadline import (
    TASK_DEADLINE_FIELDS,
    ScheduleEdit,
    ScheduleOrigin,
    ScheduleParent,
    SchedulePlan,
    TaskWindow,
)
from mp_crm.records.task_dependency_graph import TaskDependencyGraph, schedule_plan
from mp_crm.relations.models import RecordReference

if TYPE_CHECKING:
    from collections.abc import Mapping

    from sqlalchemy import ColumnElement, Table
    from sqlalchemy.sql.selectable import Exists, Subquery

    from mp_crm.core.execution.task_deadline_jobs import TaskDeadlineJobs
    from mp_crm.orm.calculations.data_source import CalculationDataSource
    from mp_crm.orm.query_tables import QueryTables
    from mp_crm.records.models import RecordResult
    from mp_crm.relations.graph import RelationGraph


def _private_memberships(graph: RelationGraph, tables: QueryTables) -> Subquery:
    relation = graph.get("TaskList", "owner")
    lists = tables.record(relation.source)
    owners = tables.relation(relation)
    memberships = tables.relation(graph.get("Task", "lists"))
    return (
        select(memberships.c.source_id.label("task"), owners.c.target_id.label("owner"))
        .select_from(
            memberships.join(
                lists, memberships.c.target_id == lists.c.record_id
            ).outerjoin(owners, owners.c.source_id == lists.c.record_id)
        )
        .where(lists.c.isPrivate.is_(True))
        .subquery()
    )


def _private_source(
    private: Subquery,
    edges: Table,
    source: ColumnElement[object],
    target: ColumnElement[object],
) -> Exists:
    source_scope, target_scope = private.alias(), private.alias()
    target_restricts = (
        select(1)
        .where(
            target_scope.c.task == target,
            target_scope.c.owner == source_scope.c.owner,
        )
        .correlate(edges, source_scope)
        .exists()
    )
    return (
        select(1)
        .where(source_scope.c.task == source, ~target_restricts)
        .correlate(edges)
        .exists()
    )


def _active_edges(graph: RelationGraph, tables: QueryTables) -> Subquery:
    edges = tables.relation(graph.get("Task", "parent"))
    private = _private_memberships(graph, tables)
    expand = ~_private_source(private, edges, edges.c.source_id, edges.c.target_id)
    inherit = ~_private_source(private, edges, edges.c.target_id, edges.c.source_id)
    task = tables.record(graph.get("Task", "parent").source)
    active = (
        select(identity_table.c.id)
        .join(task, task.c.record_id == identity_table.c.id)
        .where(
            identity_table.c.deleted_at.is_(None),
            task.c.workflowStatus.is_distinct_from("cancelled"),
        )
    )
    return (
        select(
            edges.c.source_id,
            edges.c.target_id,
            expand.label("expand"),
            inherit.label("inherit"),
        )
        .where(
            edges.c.source_id.in_(active),
            edges.c.target_id.in_(active),
        )
        .subquery()
    )


async def schedule_rows(
    source: CalculationDataSource, seeds: tuple[UUID, ...], *, lock: bool
) -> tuple[dict[UUID, RecordResult], dict[UUID, ScheduleParent], TaskDependencyGraph]:
    graph = source.catalogue.active_relations
    edges = _active_edges(graph, await source.query_tables())
    tables = await source.query_tables()
    physical = graph.definition("Task")
    deps = (
        tables.relation(graph.get("Task", "predecessors"))
        if any(r.key == "predecessors" and not r.archived for r in physical.relations)
        else None
    )
    active = (
        select(identity_table.c.id)
        .join(
            tables.record(physical),
            tables.record(physical).c.record_id == identity_table.c.id,
        )
        .where(
            identity_table.c.deleted_at.is_(None),
            tables.record(physical).c.workflowStatus.is_distinct_from("cancelled"),
        )
    )
    hierarchy = select(edges.c.source_id, edges.c.target_id)
    links = (
        union_all(
            hierarchy,
            select(deps.c.source_id, deps.c.target_id).where(
                deps.c.source_id.in_(active), deps.c.target_id.in_(active)
            ),
        ).subquery()
        if deps is not None
        else hierarchy.subquery()
    )
    related = (
        select(identity_table.c.id)
        .where(identity_table.c.id.in_(seeds))
        .cte("schedule_related", recursive=True)
    )
    related = related.union(
        select(
            case(
                (links.c.source_id == related.c.id, links.c.target_id),
                else_=links.c.source_id,
            )
        ).where(
            or_(links.c.source_id == related.c.id, links.c.target_id == related.c.id)
        )
    )
    pairs = (
        (
            await source.executor.execute(
                select(
                    related.c.id, edges.c.target_id, edges.c.expand, edges.c.inherit
                ).select_from(
                    related.outerjoin(edges, edges.c.source_id == related.c.id)
                )
            )
        )
        .tuples()
        .all()
    )
    refs = tuple(RecordReference("Task", task_id) for task_id, _, _, _ in pairs)
    rows: dict[UUID, RecordResult] = {}
    for batch in batched(sorted(refs), 500, strict=False):
        if lock:
            await lock_materialized_records(source, batch)
        rows.update(
            {
                ref.record_id: row
                for ref, row in (await source.records_by_reference(batch)).items()
                if row is not None and row.deleted_at is None
            }
        )
    parent_ids = {parent for _, parent, _, _ in pairs if parent in rows}
    auto_schedule: set[UUID] = set()
    if parent_ids:
        location = task_location_columns(
            graph.get("Task", "lists"), graph.get("Task", "contexts"), tables
        )
        enabled = select(task_board_lists.c.list_id).where(
            task_board_lists.c.auto_schedule_parents.is_(True)
        )
        auto_schedule.update(
            await source.executor.scalars(
                select(identity_table.c.id).where(
                    identity_table.c.id.in_(parent_ids),
                    func.coalesce(location.list_id, location.crm_id).in_(enabled),
                )
            )
        )
    parents = {
        child: ScheduleParent(parent, expand, inherit, parent in auto_schedule)
        for child, parent, expand, inherit in pairs
        if child in rows and parent in rows
    }
    constraints = TaskDependencyGraph()
    if deps is not None:
        private_source = _private_source(
            _private_memberships(graph, tables),
            deps,
            deps.c.target_id,
            deps.c.source_id,
        )
        for successor, predecessor, restricted in await source.executor.execute(
            select(deps.c.source_id, deps.c.target_id, private_source).where(
                deps.c.source_id.in_(rows),
                deps.c.target_id.in_(rows),
                deps.c.source_id.in_(active),
                deps.c.target_id.in_(active),
            )
        ):
            constraints.predecessors.setdefault(successor, set()).add(predecessor)
            if restricted:
                constraints.private_edges.add((successor, predecessor))
        await _milestone_types(source, rows, constraints)
    return rows, parents, constraints


async def _milestone_types(
    source: CalculationDataSource,
    rows: Mapping[UUID, RecordResult],
    constraints: TaskDependencyGraph,
) -> None:
    if not constraints.predecessors and not any(
        r.values.get("typeId") for r in rows.values()
    ):
        return
    types = [
        item.id
        for item in (await read_task_types(source.executor)).types
        if item.is_milestone
    ]
    board_ids = {
        UUID(str(r.values["boardId"])) for r in rows.values() if r.values.get("boardId")
    }
    boards = {
        str(board.id): board
        for item in await source.executor.scalars(
            select(task_boards.c.definition).where(task_boards.c.id.in_(board_ids))
        )
        if (board := TaskBoard.model_validate(item))
    }
    for key, row in rows.items():
        if row.values.get("typeId") in types:
            constraints.milestones.add(key)
        board = boards.get(str(row.values.get("boardId")))
        allowed = board.allowed_type_ids if board else types
        target = next((t for t in types if t in allowed), None)
        if target is not None:
            constraints.milestone_types[key] = target


async def refresh_task_deadlines(  # noqa: PLR0913 - transaction inputs and originating scheduling intent
    source: CalculationDataSource,
    references: frozenset[RecordReference],
    preserve: frozenset[RecordReference],
    changes: Mapping[RecordReference, frozenset[str]] | None,
    jobs: TaskDeadlineJobs | None,
    origin: ScheduleOrigin | None,
) -> dict[RecordReference, frozenset[str]]:
    task = source.catalogue.objects.get("Task")
    if task is None or not any(field.key == "scheduledEndAt" for field in task.fields):
        return {}
    seeds = await _seeds(source, references, changes)
    if not seeds:
        return {}
    rows, parents, dependencies = await schedule_rows(source, tuple(seeds), lock=True)
    edit = None
    if origin and origin.previous.id in rows:
        previous = origin.previous
        edit = ScheduleEdit(
            previous.id,
            TaskWindow.read(previous.values),
            TaskWindow.read(rows[previous.id].values),
        )
    zone = ZoneInfo(origin.time_zone if origin else "UTC")
    plan = schedule_plan(rows, parents, dependencies, edit, zone)
    await _require_booking_alignment(source, plan)
    if set(plan.proposed_milestones) != (origin.milestones if origin else set()):
        fail_conflict("Preview the task schedule and confirm the milestone conversions")
    if plan.choices:
        fail_conflict(
            "Preview the task schedule and choose an interval for this deadline"
        )
    writes = _schedule_writes(rows, plan, zone)
    await persist_materialized(source, source.catalogue, writes, preserve)
    if jobs:
        for ref, write in writes.items():
            window = plan.windows[ref.record_id]
            if "dueAt" in write.values:
                await jobs.reschedule(ref.record_id, window.due)
            if {"startAt", "scheduledEndAt"} & write.values.keys():
                await jobs.reschedule_interval(ref.record_id, window.start, window.end)
    return {ref: frozenset(write.values) for ref, write in writes.items()}


async def _require_booking_alignment(
    source: CalculationDataSource, plan: SchedulePlan
) -> None:
    shifted = {
        key: plan.windows[key].start
        for key, reason in plan.reasons.items()
        if reason == "predecessor" and plan.windows[key].start
    }
    if not shifted:
        return
    graph = source.catalogue.active_relations
    tables = await source.query_tables()
    for key in ("Booking", "Occupancy"):
        if key not in source.catalogue.objects:
            continue
        table = tables.record(graph.definition(key))
        edge = tables.relation(graph.get(key, "task"))
        query = (
            select(edge.c.target_id, table.c.startAt)
            .select_from(
                edge.join(table, table.c.record_id == edge.c.source_id).join(
                    identity_table, identity_table.c.id == edge.c.source_id
                )
            )
            .where(identity_table.c.deleted_at.is_(None), edge.c.target_id.in_(shifted))
        )
        for task, start in await source.executor.execute(query):
            bound = shifted[task]
            if bound is not None and start < bound:
                fail_conflict(
                    "Preview the schedule to resolve the reservation conflict"
                )


async def _seeds(
    source: CalculationDataSource,
    references: frozenset[RecordReference],
    changes: Mapping[RecordReference, frozenset[str]] | None,
) -> set[UUID]:
    seeds = {
        item.record_id
        for item in references
        if item.object_key == "Task"
        and (
            changes is None
            or item not in changes
            or changes[item] & TASK_DEADLINE_FIELDS
        )
    }
    lists = tuple(
        item.record_id
        for item in references
        if item.object_key == "TaskList"
        and (changes is None or item not in changes or "isPrivate" in changes[item])
    )
    if lists:
        tables = await source.query_tables()
        memberships = tables.relation(
            source.catalogue.active_relations.get("Task", "lists")
        )
        seeds.update(
            (
                await source.executor.scalars(
                    select(memberships.c.source_id).where(
                        memberships.c.target_id.in_(lists)
                    )
                )
            ).all()
        )
    return seeds


def _schedule_writes(
    rows: Mapping[UUID, RecordResult], plan: SchedulePlan, zone: ZoneInfo
) -> dict[RecordReference, MaterializedChange]:
    writes: dict[RecordReference, MaterializedChange] = {}
    for task_id, window in plan.windows.items():
        row = rows[task_id]
        values = window.values()
        if task_id in plan.proposed_milestones:
            values["typeId"] = plan.proposed_milestones[task_id]
        del values["allDay"]  # Cascades preserve each task's scheduling mode.
        if (window.start, window.end) != (
            row.values["startAt"],
            row.values["scheduledEndAt"],
        ):
            values["duration"] = window.duration(zone)
        patch = {
            key: value for key, value in values.items() if row.values[key] != value
        }
        if patch:
            writes[RecordReference("Task", task_id)] = MaterializedChange(row, patch)
    return writes
