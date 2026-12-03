"""Task predecessor-edge attributes and the shared record transition gate."""

from uuid import UUID

from sqlalchemy import Table, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.orm.query_tables import QueryTables
from mp_crm.records.errors import fail_not_found, fail_value
from mp_crm.records.models import ObjectDefinition, RecordResult, ScalarValue
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table
from mp_crm.records.task_boards import TaskBoard
from mp_crm.records.task_dependencies import DependencyRules
from mp_crm.relations.graph import RelationGraph


class TaskDependencyEdges:
    def __init__(
        self, session: AsyncSession, graph: RelationGraph, tables: QueryTables
    ) -> None:
        self.session = session
        self.tasks = tables.record(graph.get("Task", "predecessors").source)
        self.edges = tables.relation(graph.get("Task", "predecessors"))
        self.lists = tables.relation(graph.get("Task", "lists"))

    async def list_ids(self, ids: tuple[UUID, UUID]) -> dict[UUID, UUID]:
        rows = await self.session.execute(
            select(self.lists.c.source_id, self.lists.c.target_id).where(
                self.lists.c.source_id.in_(ids)
            )
        )
        return dict(rows.tuples().all())

    async def rules(self, successor: UUID, predecessor: UUID) -> DependencyRules:
        edge = (
            await self.session.execute(
                select(self.edges.c.transition_rules).where(
                    self.edges.c.source_id == successor,
                    self.edges.c.target_id == predecessor,
                )
            )
        ).one_or_none()
        if edge is None:
            fail_not_found("Task dependency was not found")
        return DependencyRules.model_validate(edge[0] or {})

    async def save(
        self, successor: UUID, predecessor: UUID, rules: DependencyRules
    ) -> None:
        await self.session.execute(
            update(self.edges)
            .where(
                self.edges.c.source_id == successor,
                self.edges.c.target_id == predecessor,
            )
            .values(transition_rules=rules.model_dump(mode="json", by_alias=True))
        )

    async def require_transition(
        self, current: RecordResult, values: dict[str, ScalarValue]
    ) -> None:
        completing = (
            values.get("completed") is True and current.values["completed"] is not True
        )
        stage = values.get("stageId", current.values.get("stageId"))
        board = values.get("boardId", current.values.get("boardId"))
        moving = stage is not None and (stage, board) != (
            current.values.get("stageId"),
            current.values.get("boardId"),
        )
        if not (completing or moving):
            return
        rows = await self.session.execute(
            select(
                self.edges.c.transition_rules,
                self.tasks.c.completed,
                self.tasks.c.stageId,
            )
            .select_from(
                self.edges.join(
                    self.tasks, self.tasks.c.record_id == self.edges.c.target_id
                ).join(identity_table, identity_table.c.id == self.edges.c.target_id)
            )
            .where(
                self.edges.c.source_id == current.id,
                identity_table.c.deleted_at.is_(None),
                self.tasks.c.workflowStatus.is_distinct_from("cancelled"),
            )
        )
        for raw, completed, old_stage in rows:
            rules = DependencyRules.model_validate(raw or {})
            if completing and not completed and rules.block_completion:
                fail_value("Complete the predecessor before completing this task")
            if moving:
                rules.require_transition(old_stage, board, stage)


async def require_predecessors(
    registry: Registry,
    session: AsyncSession,
    definition: ObjectDefinition,
    current: RecordResult,
    values: dict[str, ScalarValue],
) -> None:
    if (
        definition.key == "Task"
        and {"completed", "stageId", "boardId"} & values.keys()
        and any(r.key == "predecessors" for r in definition.relations)
    ):
        graph = await registry.relations(session)
        edges = TaskDependencyEdges(session, graph, registry.query_tables(session))
        await edges.require_transition(current, values)


def validate_rule_boards(
    rules: DependencyRules,
    previous: tuple[TaskBoard, ...],
    subsequent: tuple[TaskBoard, ...],
) -> None:
    source_stages = {stage.id for board in previous for stage in board.stages}
    destinations = {
        board.id: {stage.id for stage in board.stages} for board in subsequent
    }
    for rule in rules.stage_rules:
        if (
            rule.predecessor_stage_id not in source_stages
            or rule.successor_board_id not in destinations
            or not set(rule.allowed_stage_ids) <= destinations[rule.successor_board_id]
        ):
            fail_value("Choose stages from the tasks' available boards")


async def require_live_rule_stages(
    session: AsyncSession,
    edges: Table,
    old: tuple[TaskBoard, ...],
    new: tuple[TaskBoard, ...],
) -> None:
    remaining = {s.id for board in new for s in board.stages}
    removed = {s.id for board in old for s in board.stages} - remaining
    removed_boards = {board.id for board in old} - {board.id for board in new}
    rules = edges.c.transition_rules
    conditions = [
        rules.contains({"stageRules": [{"successorBoardId": str(key)}]})
        for key in removed_boards
    ]
    for key in removed:
        conditions.extend(
            (
                rules.contains({"stageRules": [{"predecessorStageId": str(key)}]}),
                rules.contains({"stageRules": [{"allowedStageIds": [str(key)]}]}),
            )
        )
    if conditions and await session.scalar(
        select(edges.c.source_id).where(or_(*conditions)).limit(1)
    ):
        fail_value(
            "Update the task dependency rules before removing their board or stage"
        )
