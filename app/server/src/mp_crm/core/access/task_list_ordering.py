"""Change one list's display order without modifying membership or definitions."""

from dataclasses import dataclass
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.presentation.kanban_order import Placement, plan_move
from mp_crm.records.errors import fail_conflict
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import (
    RecordReference,
    RelationDefinition,
    RelationEndpoint,
)


@dataclass(frozen=True, slots=True)
class TaskListReorder:
    task_id: UUID
    list_id: UUID | None
    expected_version: int
    model_revision: str
    anchor: UUID
    placement: str
    as_sibling: bool = False


class TaskListOrdering:
    def __init__(  # noqa: PLR0913 - share authorized record mutation and ordering transaction
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        relations: RelationRepository,
        writer: RecordWriter,
        commands: AuthorizedRecordCommands,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._scope = scope
        self._relations = relations
        self._writer = writer
        self._commands = commands

    async def reorder(self, actor: UUID, command: TaskListReorder) -> None:
        async def operation() -> None:
            decision = await self._authorization.resolve(actor, "Task")
            require_model_revision(decision, command.model_revision)
            if command.list_id is not None:
                if not decision.field_readable("lists"):
                    raise AccessDeniedError
                lists = await self._authorization.resolve(actor, "TaskList")
                await self._scope.require_many(lists, (command.list_id,), "update")
            await self._scope.require_many(decision, (command.anchor,))
            task = await self._scope.require(
                decision, command.task_id, "update", lock=True
            )
            if task.version != command.expected_version:
                fail_conflict("The task changed before it was reordered")
            relation = (await self._relations.graph()).get("Task", "lists")
            await self._relations.lock(relation)
            nested, parent_changed = await self._align_parent(
                decision, command, relation
            )
            original = (
                await self._relations.task_list_order(relation, command.list_id)
                if command.list_id is not None and not nested
                else await self._relations.task_order(decision.definition.id)
            )
            if command.task_id not in original or command.anchor not in original:
                fail_conflict("The task or its neighbour is no longer in this list")
            order = plan_move(
                original, command.task_id, Placement(command.placement, command.anchor)
            )
            if order != original:
                if command.list_id is not None and not nested:
                    await self._relations.set_task_list_order(
                        relation, command.list_id, order
                    )
                else:
                    await self._relations.set_task_order(order)
                if parent_changed:
                    return
                await self._writer.update(
                    "Task",
                    task.id,
                    task.version,
                    {},
                    force_version_bump=True,
                    actor_id=actor,
                )

        await self._uow.execute(operation)

    async def _align_parent(
        self,
        decision: RecordDecision,
        command: TaskListReorder,
        relation: RelationDefinition,
    ) -> tuple[bool, bool]:
        parent_changed = False
        nested = False
        if command.as_sibling and decision.actor_id is not None:
            if not decision.field_readable("parent"):
                raise AccessDeniedError
            parents = (await self._relations.graph()).get("Task", "parent")
            await self._relations.lock(parents)
            parent = await self._relations.current_to_one(
                RelationEndpoint(parents, RecordReference("Task", command.anchor))
            )
            previous = await self._relations.current_to_one(
                RelationEndpoint(parents, RecordReference("Task", command.task_id))
            )
            nested = parent is not None
            if command.list_id is not None:
                for member in (command.task_id, command.anchor):
                    await self._require_in_list(
                        member, command.list_id, relation, parents
                    )
            if previous != parent:
                values: dict[str, object] = {
                    "parent": str(parent.record_id) if parent else None
                }
                if parent is None and command.list_id is not None:
                    values["lists"] = [str(command.list_id)]
                await self._commands.update(
                    decision.actor_id,
                    "Task",
                    command.task_id,
                    RecordPatch(
                        command.expected_version, command.model_revision, values
                    ),
                )
                parent_changed = True
        return nested, parent_changed

    async def _require_in_list(
        self,
        member: UUID,
        list_id: UUID,
        relation: RelationDefinition,
        parents: RelationDefinition,
    ) -> None:
        cursor = RecordReference("Task", member)
        visited = set[UUID]()
        while cursor.record_id not in visited:
            visited.add(cursor.record_id)
            owner = await self._relations.current(RelationEndpoint(relation, cursor))
            if any(item.record_id == list_id for item in owner):
                return
            ancestor = await self._relations.current_to_one(
                RelationEndpoint(parents, cursor)
            )
            if ancestor is None or owner:
                fail_conflict("The task is no longer in this list")
            cursor = ancestor
        fail_conflict("Invalid task hierarchy")
