"""Move a Task between workspace lists while retaining its independent CRM links."""

from dataclasses import dataclass, replace
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.models import TaskWorkspaceQuery
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.task_workspace import task_membership
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.crm_task_roots import CrmTaskRootRepository
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.pipelines.store import PipelineStore
from mp_crm.presentation.entity_ui import task_context_enabled
from mp_crm.records.errors import fail_conflict, fail_not_found, fail_value
from mp_crm.records.models import RecordResult
from mp_crm.records.reader import RecordReader
from mp_crm.records.task_placement import TaskPlacement
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.task_root_membership import placing_crm_task


@dataclass(frozen=True, slots=True)
class TaskListMove:
    task_id: UUID
    source_list_id: UUID | None
    target_list_id: UUID | None
    expected_version: int
    model_revision: str
    confirmed: bool
    time_zone: str
    crm_object: str | None = None
    crm_record: UUID | None = None
    link_only: bool = False
    parent_id: UUID | None = None
    detach_record: bool = False


@dataclass(frozen=True, slots=True)
class TaskListMoveResult:
    record: RecordResult | None = None
    confirmation_required: bool = False
    context_required: bool = False


@dataclass(frozen=True, slots=True)
class CrmDestination:
    object_id: UUID
    owner: RecordReference | None
    parent: UUID | None

    def context_values(self) -> list[dict[str, str]]:
        if self.owner is None:
            return []
        return [
            {"objectKey": self.owner.object_key, "recordId": str(self.owner.record_id)}
        ]


class TaskListMoves:
    def __init__(  # noqa: PLR0913 - use the existing authorization and record mutation ports
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        records: AuthorizedRecordCommands,
        repository: RelationRepository,
        reader: RecordReader,
        roots: CrmTaskRootRepository,
        pipelines: PipelineStore,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._scope = scope
        self._records = records
        self._repository = repository
        self._reader = reader
        self._roots = roots
        self._pipelines = pipelines

    async def location(self, actor: UUID, task_id: UUID) -> dict[str, object]:
        locations = await self.locations(actor, (task_id,))
        if task_id not in locations:
            fail_not_found("Task was not found")
        return locations[task_id]

    async def locations(
        self, actor: UUID, task_ids: tuple[UUID, ...]
    ) -> dict[UUID, dict[str, object]]:
        async def operation() -> dict[UUID, dict[str, object]]:
            decision = await self._authorization.resolve(actor, "Task")
            decision.require("read")
            selection = decision.selection("read")
            visible = await self._reader.visible_ids("Task", task_ids, selection)
            rows = await self._repository.task_locations(tuple(visible))
            graph = await self._repository.graph()
            crm_keys = {
                item.id: item.key for item in graph.get("Task", "contexts").targets
            }
            result: dict[UUID, dict[str, object]] = {}
            groups: dict[TaskWorkspaceQuery, list[UUID]] = {}
            for task_id, (kind, list_id, crm_id, ambiguous) in rows.items():
                result[task_id] = {"kind": kind, "ambiguous": ambiguous}
                if list_id is not None or crm_id is not None:
                    target = TaskWorkspaceQuery(
                        object_key=crm_keys[crm_id] if crm_id is not None else None,
                        list_id=list_id,
                    )
                    groups.setdefault(target, []).append(task_id)
            for target, members in groups.items():
                try:
                    workspace = task_membership(decision, target)
                except AccessDeniedError:
                    continue
                matches = await self._reader.visible_ids(
                    "Task", tuple(members), replace(selection, task_workspace=workspace)
                )
                for task_id in matches:
                    if target.list_id is not None:
                        result[task_id]["listId"] = str(target.list_id)
                    elif target.object_key is not None:
                        result[task_id]["crmObject"] = target.object_key
            return result

        return await self._uow.execute(operation, read=True)

    async def move(self, actor: UUID, move: TaskListMove) -> TaskListMoveResult:
        async def operation() -> TaskListMoveResult:
            if (move.target_list_id is not None and move.crm_object) or (
                move.crm_record and not move.crm_object
            ):
                fail_value("Choose one destination list")
            decision = await self._authorization.resolve(actor, "Task")
            require_model_revision(decision, move.model_revision)
            record = await self._scope.require(
                decision, move.task_id, "update", lock=True
            )
            if record.version != move.expected_version:
                fail_conflict("The task has changed since the move started")
            if await self._roots.source(record.id):
                fail_value("A CRM root task must remain attached to its owning record")
            if move.link_only and not (move.crm_record or move.detach_record):
                fail_value("Choose a CRM record")
            if move.target_list_id is not None:
                lists = await self._authorization.resolve(actor, "TaskList")
                await self._scope.require_many(lists, (move.target_list_id,))
            if (
                move.link_only
                or move.parent_id
                or move.detach_record
                or move.crm_object
            ):
                return await self._crm_branch(actor, move, record)
            return await self._place(actor, move, record)

        return await self._uow.execute(operation)

    async def _crm_branch(
        self, actor: UUID, move: TaskListMove, record: RecordResult
    ) -> TaskListMoveResult:
        child = RecordReference("Task", record.id)
        parent = await self._repository.endpoint("Task", "parent", child, reverse=False)
        await self._repository.lock(parent.relation)
        destination = await self._destination(actor, move, child)
        kind, list_id, crm_id, ambiguous = await self._repository.task_location(
            record.id
        )
        if move.source_list_id and list_id != move.source_list_id:
            fail_conflict("The task is no longer in the source list")
        if (
            not any(
                (
                    move.link_only,
                    move.crm_record,
                    move.parent_id,
                    move.detach_record,
                    ambiguous,
                )
            )
            and crm_id == destination.object_id
        ):
            return TaskListMoveResult()
        if move.link_only and not destination.parent and kind != "crm":
            saved = await self._records.update(
                actor,
                "Task",
                record.id,
                RecordPatch(
                    record.version,
                    move.model_revision,
                    {"contexts": destination.context_values()},
                    move.time_zone,
                ),
            )
            await self._repository.set_task_location(record.id, kind, None)
            return TaskListMoveResult(record=saved)
        nodes = [child]
        for node in nodes:
            children = replace(parent, anchor=node, reverse=True)
            nodes.extend(await self._repository.current(children))
        decision = await self._authorization.resolve(actor, "Task")
        await self._scope.require_many(
            decision, tuple(node.record_id for node in nodes), "update"
        )
        if destination.parent in {node.record_id for node in nodes}:
            fail_value("A task cannot be nested inside its own branch")
        if not move.confirmed and await self._branch_private(nodes, parent):
            return TaskListMoveResult(confirmation_required=True)
        for node in nodes:
            await self._place_crm_node(actor, move, node, destination)
        return TaskListMoveResult(
            record=decision.public_record(await self._repository.record(child))
        )

    async def _destination(
        self,
        actor: UUID,
        move: TaskListMove,
        source: RecordReference,
    ) -> CrmDestination:
        if not move.crm_object:
            fail_value("Choose a CRM list")
        if sum((bool(move.crm_record), bool(move.parent_id), move.detach_record)) > 1:
            fail_value("Choose one CRM destination")
        graph = await self._repository.graph()
        target = graph.get("Task", "contexts").target(move.crm_object)
        if not task_context_enabled(target):
            fail_value("This CRM object has no task list")
        decision = await self._authorization.resolve(actor, target.key)
        decision.require("read")
        if move.crm_record:
            owner = RecordReference(target.key, move.crm_record)
            await self._scope.require_many(decision, (move.crm_record,))
            parent = await self._active_root(owner)
            return CrmDestination(target.id, owner, parent)
        if move.detach_record:
            return CrmDestination(target.id, None, None)
        if move.parent_id:
            tasks = await self._authorization.resolve(actor, "Task")
            await self._scope.require_many(tasks, (move.parent_id,))
            kind, _, crm_id, _ = await self._repository.task_location(move.parent_id)
            if (kind, crm_id) != ("crm", target.id):
                fail_value("Parent must belong to the destination CRM list")
            source = RecordReference("Task", move.parent_id)
        context = await self._repository.endpoint(
            "Task", "contexts", source, reverse=False
        )
        owners = [
            ref
            for ref in await self._repository.current(context)
            if ref.object_key == target.key
        ]
        if len(owners) > 1:
            fail_value("Choose one CRM owner")
        owner = next(iter(owners), None)
        parent = move.parent_id or (await self._active_root(owner) if owner else None)
        return CrmDestination(target.id, owner, parent)

    async def _active_root(self, owner: RecordReference) -> UUID | None:
        if not await self._roots.active_owner(owner, self._pipelines):
            return None
        parent = await self._roots.task_id(owner.record_id)
        if parent is None:
            fail_conflict("The CRM root task is being prepared")
        return parent

    async def _branch_private(
        self, nodes: list[RecordReference], parent: RelationEndpoint
    ) -> bool:
        inspect = set(nodes)
        previous = await self._repository.current_to_one(parent)
        while previous and previous not in inspect:
            inspect.add(previous)
            previous = await self._repository.current_to_one(
                replace(parent, anchor=previous)
            )
        for node in inspect:
            lists = await self._repository.endpoint(
                "Task", "lists", node, reverse=False
            )
            if await self._removing_private(
                list(await self._repository.current(lists)), None
            ):
                return True
        return False

    async def _place_crm_node(
        self,
        actor: UUID,
        move: TaskListMove,
        node: RecordReference,
        destination: CrmDestination,
    ) -> None:
        row = await self._repository.record(node, lock=True)
        values: dict[str, object] = {
            "contexts": destination.context_values(),
            "lists": [],
        }
        if node.record_id == move.task_id:
            values["parent"] = str(destination.parent) if destination.parent else None
        current = await self._repository.task_location(node.record_id)
        placement = None
        if row.values.get("boardId") and current[:3] != (
            "crm",
            None,
            destination.object_id,
        ):
            task_type = row.values.get("typeId")
            placement = TaskPlacement(None, None, str(task_type) if task_type else None)
            values.update(placement.values())
        with placing_crm_task(node.record_id):
            await self._records.update(
                actor,
                "Task",
                node.record_id,
                RecordPatch(row.version, move.model_revision, values, move.time_zone),
                force_version_bump=True,
                task_placement=placement,
            )
        await self._repository.set_task_location(
            node.record_id, "crm", destination.object_id
        )

    async def _place(
        self, actor: UUID, move: TaskListMove, record: RecordResult
    ) -> TaskListMoveResult:
        kind = "list" if move.target_list_id else "inbox"
        crm_id = None
        endpoint = await self._repository.endpoint(
            "Task", "lists", RecordReference("Task", record.id), reverse=False
        )
        members = await self._repository.current(endpoint)
        if move.source_list_id is not None and all(
            item.record_id != move.source_list_id for item in members
        ):
            fail_conflict("The task is no longer in the source list")
        removals = [item for item in members if item.record_id != move.target_list_id]
        if not move.confirmed and await self._removing_private(
            removals, move.target_list_id
        ):
            return TaskListMoveResult(confirmation_required=True)
        (
            current,
            current_list,
            current_crm,
            ambiguous,
        ) = await self._repository.task_location(record.id)
        add_list = move.target_list_id is not None and all(
            item.record_id != move.target_list_id for item in members
        )
        values: dict[str, object] = {}
        if add_list or removals:
            values["lists"] = {
                "add": [str(move.target_list_id)] if add_list else [],
                "remove": [str(item.record_id) for item in removals],
            }
        if (
            not values
            and not ambiguous
            and (current, current_list, current_crm)
            == (kind, move.target_list_id, crm_id)
        ):
            return TaskListMoveResult()
        placement = None
        if record.values.get("boardId") and (current, current_list, current_crm) != (
            kind,
            move.target_list_id,
            crm_id,
        ):
            task_type = record.values.get("typeId")
            placement = TaskPlacement(None, None, str(task_type) if task_type else None)
            values.update(placement.values())
        saved = await self._records.update(
            actor,
            "Task",
            record.id,
            RecordPatch(
                move.expected_version, move.model_revision, values, move.time_zone
            ),
            force_version_bump=True,
            task_placement=placement,
        )
        await self._repository.set_task_location(record.id, kind, crm_id)
        return TaskListMoveResult(record=saved)

    async def _removing_private(
        self, removals: list[RecordReference], destination: UUID | None
    ) -> bool:
        if not removals:
            return False
        if destination is not None:
            target = await self._repository.record(
                RecordReference("TaskList", destination)
            )
            if target.values.get("isPrivate") is True:
                return False
        for item in removals:
            if (await self._repository.record(item, archived=True)).values.get(
                "isPrivate"
            ) is True:
                return True
        return False
