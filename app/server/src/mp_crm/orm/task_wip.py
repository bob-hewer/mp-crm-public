"""Count active tasks in opted-in stages per physical person under a contact lock."""

from collections.abc import Generator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from uuid import UUID

from sqlalchemy import func, or_, select, tuple_

from mp_crm.orm.board_wip import BoardPlacement, check_board_limits
from mp_crm.orm.crm_wip import crm_occupancy, crm_wip_candidate
from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.orm.task_boards import read_task_types
from mp_crm.records.errors import PerformerCapacityError
from mp_crm.records.models import RecordResult
from mp_crm.records.storage import identity_table, task_boards
from mp_crm.records.task_boards import TaskBoard

_PENDING: ContextVar[tuple[UUID, Mapping[str, object]] | None] = ContextVar(
    "task_wip_pending", default=None
)


@contextmanager
def wip_candidate(task: UUID, values: Mapping[str, object]) -> Generator[None]:
    token = _PENDING.set((task, values))
    try:
        yield
    finally:
        _PENDING.reset(token)


def _candidate_values(
    record: RecordResult, values: Mapping[str, object]
) -> dict[str, object]:
    pending = _PENDING.get()
    return (
        dict(record.values)
        | dict(pending[1] if pending and pending[0] == record.id else {})
        | dict(values)
    )


async def check_task_board_limits(  # noqa: PLR0913 - placement, changed assignment and preview mode
    store: ResourceStore,
    record: RecordResult,
    values: Mapping[str, object],
    *,
    creating: bool = False,
    reassigned: bool = False,
    lock: bool = True,
) -> None:
    merged = _candidate_values(record, values)
    if not merged.get("boardId") or not merged.get("stageId"):
        return
    session = store.records.session
    board_id = UUID(str(merged["boardId"]))
    raw = await session.scalar(
        select(task_boards.c.definition).where(task_boards.c.id == board_id)
    )
    if raw is None:
        return
    board = TaskBoard.model_validate(raw)
    stage = next((s for s in board.stages if str(s.id) == str(merged["stageId"])), None)
    if stage is None or not any(
        (
            board.wip_limit,
            board.wip_limit_per_performer,
            stage.wip_limit,
            stage.wip_limit_per_performer,
        )
    ):
        return
    graph = await store.graph()
    tables = store.tables()
    edge = tables.relation(graph.get("Task", "assignee"))
    user = await session.scalar(
        select(edge.c.target_id).where(edge.c.source_id == record.id)
    )
    if "assignee" in values:
        specified = UUID(str(values["assignee"])) if values["assignee"] else None
        reassigned = reassigned or user != specified
        user = specified
    await check_board_limits(
        session,
        record.id,
        tables.record(graph.definition("Task")),
        edge,
        BoardPlacement(
            board.id,
            str(stage.id),
            "boardId",
            "stageId",
            frozenset(str(s.id) for s in board.stages if s.counts_toward_board_wip),
            None if creating else record.values.get("boardId"),
            None if creating else record.values.get("stageId"),
        ),
        board,
        stage,
        assigned=user,
        reassigned=reassigned,
        lock=lock,
    )


async def wip_allowed(
    store: ResourceStore,
    record: RecordResult,
    values: Mapping[str, object],
    *,
    lock: bool = True,
) -> bool:
    merged = _candidate_values(record, values)
    if (
        merged.get("isCrmRoot") is True
        or not merged.get("boardId")
        or not merged.get("stageId")
        or merged.get("completed") is True
    ):
        return True
    graph = await store.graph()
    if not any(
        s.key == "requestedPerformers" for s in graph.definition("Task").relations
    ):
        return True
    session = store.records.session
    types, stages = await _task_policy(store)
    if merged.get("typeId") not in types:
        return True
    if (str(merged["boardId"]), str(merged["stageId"])) not in stages:
        return True
    tables = store.tables()
    assigned = tables.relation(graph.get("Task", "assignee"))
    mapping = tables.relation(graph.get("User", "contact"))
    requested = tables.relation(graph.get("Task", "requestedPerformers"))
    roles = tables.relation(graph.get("Performer", "contact"))
    persons = set(
        await session.scalars(
            select(roles.c.target_id)
            .join(requested, requested.c.target_id == roles.c.source_id)
            .where(requested.c.source_id == record.id)
        )
    )
    if "assignee" in merged and "assignee" in values:
        assignee = values["assignee"]
        if assignee:
            persons.update(
                await session.scalars(
                    select(mapping.c.target_id).where(
                        mapping.c.source_id == UUID(str(assignee))
                    )
                )
            )
    else:
        persons.update(
            await session.scalars(
                select(mapping.c.target_id)
                .join(assigned, assigned.c.target_id == mapping.c.source_id)
                .where(assigned.c.source_id == record.id)
            )
        )
    return await shared_capacity_allowed(
        store, persons, record.id, lock=lock, policy=(types, stages)
    )


async def _task_policy(store: ResourceStore) -> tuple[set[str], set[tuple[str, str]]]:
    session = store.records.session
    types = {
        t.id
        for t in (await read_task_types(session)).types
        if t.resource_modes.person == "wip"
    }
    boards = [
        TaskBoard.model_validate(data)
        for data in await session.scalars(select(task_boards.c.definition))
    ]
    stages = {
        (str(b.id), str(s.id))
        for b in boards
        for s in b.stages
        if s.counts_toward_wip and s.role not in {"success", "failure"}
    }
    return types, stages


async def shared_capacity_allowed(
    store: ResourceStore,
    persons: set[UUID],
    exclude: UUID,
    *,
    lock: bool = True,
    policy: tuple[set[str], set[tuple[str, str]]] | None = None,
) -> bool:
    if not persons:
        return True
    session = store.records.session
    graph = await store.graph()
    tables = store.tables()
    performers = tables.record(graph.definition("Performer"))
    if "wipLimit" not in performers.c:
        return True
    roles = tables.relation(graph.get("Performer", "contact"))
    task = tables.record(graph.definition("Task"))
    assigned = tables.relation(graph.get("Task", "assignee"))
    mapping = tables.relation(graph.get("User", "contact"))
    requested = tables.relation(graph.get("Task", "requestedPerformers"))
    types, stages = policy or await _task_policy(store)
    if lock:
        await store.lock_ids(persons)
    limits = (
        select(roles.c.target_id, func.min(performers.c.wipLimit))
        .select_from(
            roles.join(performers, performers.c.record_id == roles.c.source_id).join(
                identity_table, identity_table.c.id == roles.c.source_id
            )
        )
        .where(
            identity_table.c.deleted_at.is_(None),
            roles.c.target_id.in_(persons),
            performers.c.wipLimit.is_not(None),
        )
        .group_by(roles.c.target_id)
    )
    for person, limit in await session.execute(limits):
        via_user = (
            select(1)
            .select_from(
                assigned.join(mapping, assigned.c.target_id == mapping.c.source_id)
            )
            .where(
                assigned.c.source_id == task.c.record_id, mapping.c.target_id == person
            )
            .correlate(task)
            .exists()
        )
        via_role = (
            select(1)
            .select_from(
                requested.join(roles, requested.c.target_id == roles.c.source_id)
            )
            .where(
                requested.c.source_id == task.c.record_id, roles.c.target_id == person
            )
            .correlate(task)
            .exists()
        )
        occupied = await session.scalar(
            select(func.count())
            .select_from(
                task.join(identity_table, identity_table.c.id == task.c.record_id)
            )
            .where(
                identity_table.c.deleted_at.is_(None),
                task.c.record_id != exclude,
                task.c.isCrmRoot.is_not(True),
                task.c.completed.is_not(True),
                task.c.typeId.in_(types),
                tuple_(task.c.boardId, task.c.stageId).in_(stages),
                or_(via_user, via_role),
            )
        )
        if (occupied or 0) + await crm_occupancy(store, person, exclude) >= limit:
            return False
    return True


async def require_wip(
    store: ResourceStore,
    row: RecordResult,
    patch: Mapping[str, object],
    *,
    creating: bool = False,
    reassigned: bool = False,
) -> None:
    if row.object_key == "Task":
        await check_task_board_limits(
            store, row, patch, creating=creating, reassigned=reassigned
        )
        allowed = await wip_allowed(store, row, patch)
    else:
        values = _candidate_values(row, patch)
        persons = await crm_wip_candidate(
            store, row, values, creating=creating, reassigned=reassigned
        )
        allowed = not persons or await shared_capacity_allowed(store, persons, row.id)
    if not allowed:
        raise PerformerCapacityError


async def require_placement_capacity(
    store: ResourceStore,
    row: RecordResult,
    patch: Mapping[str, object],
    *,
    placement: bool,
) -> None:
    if row.object_key != "Task":
        return
    if placement or "completed" in patch:
        await require_wip(store, row, patch)
    if patch.get("completed") is True and not row.values.get("completed"):
        await store.require_future_released(row.id)
