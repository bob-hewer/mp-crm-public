"""Authorize both endpoints when reading and editing predecessor transition rules."""

from dataclasses import dataclass
from uuid import UUID

from pydantic import Field

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.task_board_settings import TaskBoardSettings
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.orm.task_dependencies import TaskDependencyEdges, validate_rule_boards
from mp_crm.records.errors import fail_conflict
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.task_boards import TaskBoard
from mp_crm.records.task_dependencies import DependencyRules
from mp_crm.relations.models import RecordReference


class DependencyRuleChange(DependencyRules):
    expected_version: int = Field(alias="expectedVersion", gt=0)
    expected_predecessor_version: int = Field(alias="expectedPredecessorVersion", gt=0)
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")


@dataclass(frozen=True, slots=True)
class DependencyEndpoints:
    successor: UUID
    predecessor: UUID

    @property
    def ids(self) -> tuple[UUID, UUID]:
        return (self.successor, self.predecessor)


def _boards(boards: tuple[TaskBoard, ...]) -> list[dict[str, object]]:
    return [
        {
            "id": str(board.id),
            "name": board.name,
            "stages": [
                {"id": str(stage.id), "name": stage.label} for stage in board.stages
            ],
        }
        for board in boards
    ]


class TaskDependencySettings:
    def __init__(  # noqa: PLR0913 - existing record permissions, models and transaction owners
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        registry: Registry,
        records: RecordRepository,
        boards: TaskBoardSettings,
        changes: IChangeRecorder,
    ) -> None:
        self.uow, self.authorization, self.scope = uow, authorization, scope
        self.registry, self.records, self.boards, self.changes = (
            registry,
            records,
            boards,
            changes,
        )

    async def rules(
        self,
        actor: UUID,
        pair: DependencyEndpoints,
        change: DependencyRuleChange | None = None,
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self.authorization.resolve(actor, "Task")
            if not (
                decision.field_readable("predecessors")
                and decision.field_readable("successors")
            ):
                raise AccessDeniedError
            await self.scope.require_many(decision, pair.ids)
            editable = (
                decision.field_writable("predecessors", "update")
                and decision.field_writable("successors", "update")
                and decision.allows("update")
                and await self.scope.visible_ids(decision, pair.ids, "update")
                == set(pair.ids)
            )
            if change and not editable:
                raise AccessDeniedError
            rows = {
                i: await self.scope.require(
                    decision, i, "update" if change else "read", lock=change is not None
                )
                for i in sorted(pair.ids)
            }
            session = self.records.session
            edges = TaskDependencyEdges(
                session,
                await self.registry.relations(session),
                self.registry.query_tables(session),
            )
            before = await edges.rules(*pair.ids)
            previous, subsequent, see_rules = await self._available_boards(
                actor, pair, edges, decision
            )
            if before.stage_rules and not see_rules:
                if change:
                    raise AccessDeniedError
                before = before.model_copy(update={"stage_rules": ()})
                editable = False
            versions = {key: row.version for key, row in rows.items()}
            if change:
                require_model_revision(decision, change.model_revision)
                if (versions[pair.successor], versions[pair.predecessor]) != (
                    change.expected_version,
                    change.expected_predecessor_version,
                ):
                    fail_conflict("A task changed; reload its dependency rules")
                rules = DependencyRules(
                    blockCompletion=change.block_completion,
                    stageRules=change.stage_rules,
                )
                validate_rule_boards(rules, previous, subsequent)
                if rules != before:
                    await edges.save(*pair.ids, rules)
                    bumped = await self.records.bump_locked_many(
                        tuple(RecordReference("Task", key) for key in rows),
                        actor_id=actor,
                    )
                    versions = {
                        ref.record_id: row.version for ref, row in bumped.items()
                    }
                    self.changes.action(
                        "task.dependency.rules",
                        "Task",
                        pair.successor,
                        {
                            "predecessorId": str(pair.predecessor),
                            "rules": rules.model_dump(mode="json", by_alias=True),
                        },
                    )
                before = rules
            return {
                **before.model_dump(mode="json", by_alias=True),
                "canEdit": editable,
                "expectedVersion": versions[pair.successor],
                "expectedPredecessorVersion": versions[pair.predecessor],
                "modelRevision": decision.model_revision,
                "predecessorBoards": _boards(previous),
                "successorBoards": _boards(subsequent),
            }

        return await self.uow.execute(operation, read=change is None)

    async def _available_boards(
        self,
        actor: UUID,
        pair: DependencyEndpoints,
        edges: TaskDependencyEdges,
        decision: RecordDecision,
    ) -> tuple[tuple[TaskBoard, ...], tuple[TaskBoard, ...], bool]:
        if not all(
            decision.query_field_readable(key)
            for key in ("lists", "stageId", "boardId")
        ):
            return (), (), False
        lists = await edges.list_ids(pair.ids)
        list_decision = await self.authorization.resolve(actor, "TaskList")
        visible: set[UUID] = (
            await self.scope.visible_ids(list_decision, tuple(lists.values()))
            if list_decision.allows("read")
            else set()
        )
        catalogs = {
            i: (await self.boards.in_transaction(actor, i)).boards for i in visible
        }
        previous = (
            catalogs.get(lists[pair.predecessor], ())
            if pair.predecessor in lists
            else ()
        )
        subsequent = (
            catalogs.get(lists[pair.successor], ()) if pair.successor in lists else ()
        )
        return previous, subsequent, set(lists.values()) <= visible
