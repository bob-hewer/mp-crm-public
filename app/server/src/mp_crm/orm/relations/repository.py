"""Edge persistence uses the caller's existing SQLAlchemy UoW, never commit."""

from itertools import batched, groupby
from typing import TYPE_CHECKING, Any
from uuid import UUID

from sqlalchemy import (
    BigInteger,
    Select,
    Table,
    Uuid,
    and_,
    column,
    delete,
    func,
    or_,
    select,
    update,
    values,
)
from sqlalchemy.dialects.postgresql import insert

from mp_crm.calculations.paths import PathStep
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.calculations.operation_locks import require_structural_scope
from mp_crm.orm.execution.observer import buffer_for
from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.orm.task_locations import (
    remember_task_location,
    set_task_locations,
    task_location_columns,
)
from mp_crm.orm.task_wip import require_wip
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.presentation.kanban_order import MAX_ORDERED_RECORDS, RANK_STEP
from mp_crm.records.errors import (
    RelationCardinalityConflictError,
    fail_not_found,
    fail_value,
)
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.selection import (
    RecordSelection,
    RelatedTo,
    RelationFilterScope,
    RowVisibility,
)
from mp_crm.records.storage import (
    identity_table,
    task_assignment_seen,
    task_workspace_order,
)
from mp_crm.relations.active_targets import active_targets
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import (
    RecordReference,
    RelationDefinition,
    RelationEndpoint,
)

if TYPE_CHECKING:
    from mp_crm.relations.writer import RelationPlan


class RelationRepository:
    def __init__(
        self, uow: SqlAlchemyUnitOfWork, registry: Registry, records: RecordRepository
    ) -> None:
        self._uow = uow
        self._registry = registry
        self._records = records

    async def require_assignment_capacity(
        self, plans: tuple[RelationPlan, ...]
    ) -> None:
        affected: dict[RecordReference, bool] = {}
        for plan in plans:
            relation = plan.endpoint.relation
            if relation.source.key == "Task":
                relevant = relation.spec.key in {"assignee", "requestedPerformers"}
            else:
                relevant = (
                    relation.spec.target == "User"
                    and relation.source.owner_field == relation.spec.source_field
                    and any(
                        field.config.get("pipelineRole") == "status"
                        for field in relation.source.fields
                    )
                )
            if relevant:
                for ref in plan.added:
                    source = self.pair(plan.endpoint, ref)[0]
                    affected[source] = (
                        affected.get(source, False)
                        or relation.spec.key != "requestedPerformers"
                    )
        for candidate in sorted(affected):
            await require_wip(
                ResourceStore(self._records, self._registry),
                await self.record(candidate),
                {},
                reassigned=affected[candidate],
            )

    async def has_calculations(self) -> bool:
        definitions = await self._registry.all(self._uow.session)
        return any(field.computed for item in definitions for field in item.fields)

    async def graph(self) -> RelationGraph:
        return await self._registry.relations(self._uow.session)

    async def endpoint(
        self,
        source_key: str,
        relation_key: str,
        anchor: RecordReference,
        *,
        reverse: bool,
    ) -> RelationEndpoint:
        relation = (await self.graph()).get(source_key, relation_key)
        if reverse:
            relation.target(anchor.object_key)
        elif anchor.object_key != source_key:
            fail_value("Forward relation anchor has an incorrect object type")
        return RelationEndpoint(relation, anchor, reverse)

    async def lock(self, relation: RelationDefinition) -> None:
        require_structural_scope(self._uow.session)
        key = int.from_bytes(relation.id.bytes[:8], "big", signed=True)
        await self._uow.session.execute(select(func.pg_advisory_xact_lock(key)))

    async def record(
        self, reference: RecordReference, *, lock: bool = False, archived: bool = False
    ) -> RecordResult:
        definition = await self._registry.get(self._uow.session, reference.object_key)
        result = await self._records.get(
            definition, reference.record_id, lock=lock, include_archived=archived
        )
        if result is None:
            fail_not_found("Related record was not found")
        return result

    async def lock_records(
        self,
        references: set[RecordReference],
        archived: set[RecordReference],
    ) -> dict[RecordReference, RecordResult]:
        result: dict[RecordReference, RecordResult] = {}
        for object_key, group in groupby(
            sorted(references), key=lambda item: item.object_key
        ):
            definition = await self._registry.get(self._uow.session, object_key)
            for batch in batched(tuple(group), 100, strict=False):
                rows = await self._records.locked_many(
                    definition, tuple(item.record_id for item in batch)
                )
                for row in rows:
                    reference = RecordReference(object_key, row.id)
                    if row.deleted_at is not None and reference not in archived:
                        fail_not_found("Related record was not found")
                    result[reference] = row
                if any(reference not in result for reference in batch):
                    fail_not_found("Related record was not found")
        return result

    @staticmethod
    def pair(
        endpoint: RelationEndpoint, other: RecordReference
    ) -> tuple[RecordReference, RecordReference]:
        if endpoint.reverse:
            if other.object_key != endpoint.relation.source.key:
                fail_value("Reverse relation target must match its source type")
            return other, endpoint.anchor
        endpoint.relation.target(other.object_key)
        return endpoint.anchor, other

    async def contains(
        self, endpoint: RelationEndpoint, other: RecordReference
    ) -> bool:
        await self._registry.catalogue(self._uow.session)
        table = self._registry.query_tables(self._uow.session).relation(
            endpoint.relation
        )
        source, target = self.pair(endpoint, other)
        conditions = [
            table.c.source_id == source.record_id,
            table.c.target_id == target.record_id,
        ]
        if "target_object_id" in table.c:
            conditions.append(
                table.c.target_object_id
                == endpoint.relation.target(target.object_key).id
            )
        found = await self._uow.session.scalar(
            select(table.c.source_id).where(*conditions)
        )
        return found is not None

    async def _endpoint_rows(
        self, endpoint: RelationEndpoint
    ) -> Select[tuple[Any, ...]]:
        await self._registry.catalogue(self._uow.session)
        table = self._registry.query_tables(self._uow.session).relation(
            endpoint.relation
        )
        anchor = table.c.target_id if endpoint.reverse else table.c.source_id
        conditions = [anchor == endpoint.anchor.record_id]
        if endpoint.reverse and "target_object_id" in table.c:
            conditions.append(
                table.c.target_object_id
                == endpoint.relation.target(endpoint.anchor.object_key).id
            )
        return select(table).where(*conditions)

    async def has_links(self, endpoint: RelationEndpoint) -> bool:
        statement = await self._endpoint_rows(endpoint)
        return bool(await self._uow.session.scalar(select(statement.exists())))

    async def current_to_one(
        self, endpoint: RelationEndpoint
    ) -> RecordReference | None:
        if endpoint.many:
            fail_value("set is supported only on a to-one endpoint")
        statement = await self._endpoint_rows(endpoint)
        result = (await self._uow.session.execute(statement)).mappings().one_or_none()
        if result is None:
            return None
        if endpoint.reverse:
            return RecordReference(endpoint.relation.source.key, result["source_id"])
        if "target_object_id" in result:
            definition = next(
                item
                for item in endpoint.relation.targets
                if item.id == result["target_object_id"]
            )
        else:
            definition = endpoint.relation.targets[0]
        return RecordReference(definition.key, result["target_id"])

    async def task_list_order(
        self, relation: RelationDefinition, list_id: UUID
    ) -> tuple[UUID, ...]:
        table = self._registry.query_tables(self._uow.session).relation(relation)
        ids = (
            await self._uow.session.scalars(
                select(table.c.source_id)
                .join(identity_table, identity_table.c.id == table.c.source_id)
                .where(
                    table.c.target_id == list_id, identity_table.c.deleted_at.is_(None)
                )
                .order_by(
                    table.c.manual_rank.asc().nulls_last(),
                    identity_table.c.created_at,
                    identity_table.c.id,
                )
                .limit(MAX_ORDERED_RECORDS + 1)
            )
        ).all()
        if len(ids) > MAX_ORDERED_RECORDS:
            fail_value("The task list exceeds the manual ordering limit")
        return tuple(ids)

    async def task_order(self, object_id: UUID) -> tuple[UUID, ...]:
        ids = tuple(
            (
                await self._uow.session.scalars(
                    select(identity_table.c.id)
                    .outerjoin(
                        task_workspace_order,
                        task_workspace_order.c.task_id == identity_table.c.id,
                    )
                    .where(
                        identity_table.c.object_id == object_id,
                        identity_table.c.deleted_at.is_(None),
                    )
                    .order_by(
                        task_workspace_order.c.rank.asc().nulls_last(),
                        identity_table.c.created_at,
                        identity_table.c.id,
                    )
                    .limit(MAX_ORDERED_RECORDS + 1)
                )
            ).all()
        )
        if len(ids) > MAX_ORDERED_RECORDS:
            fail_value("The task workspace exceeds the manual ordering limit")
        return ids

    async def set_task_order(self, order: tuple[UUID, ...]) -> None:
        require_structural_scope(self._uow.session)
        statement = insert(task_workspace_order).values(
            [
                {"task_id": task, "rank": (index + 1) * RANK_STEP}
                for index, task in enumerate(order)
            ]
        )
        await self._uow.session.execute(
            statement.on_conflict_do_update(
                index_elements=[task_workspace_order.c.task_id],
                set_={"rank": statement.excluded.rank},
                where=task_workspace_order.c.rank.is_distinct_from(
                    statement.excluded.rank
                ),
            )
        )

    async def mark_task_assignment_seen(
        self, relation: RelationDefinition, task: UUID, actor: UUID
    ) -> bool:
        table = self._registry.query_tables(self._uow.session).relation(relation)
        source = select(table.c.source_id, table.c.target_id).where(
            table.c.source_id == task,
            table.c.target_id == actor,
        )
        saved = await self._uow.session.scalar(
            insert(task_assignment_seen)
            .from_select(["task_id", "assignee"], source)
            .on_conflict_do_nothing()
            .returning(task_assignment_seen.c.task_id)
        )
        return saved is not None

    async def set_task_location(
        self, task_id: UUID, kind: str, crm_id: UUID | None
    ) -> None:
        require_structural_scope(self._uow.session)
        await self._uow.session.execute(set_task_locations({task_id}, kind, crm_id))

    async def task_location(
        self, task_id: UUID
    ) -> tuple[str, UUID | None, UUID | None, bool]:
        return (await self.task_locations((task_id,)))[task_id]

    async def task_locations(
        self, task_ids: tuple[UUID, ...]
    ) -> dict[UUID, tuple[str, UUID | None, UUID | None, bool]]:
        graph = await self.graph()
        columns = task_location_columns(
            graph.get("Task", "lists"),
            graph.get("Task", "contexts"),
            self._registry.query_tables(self._uow.session),
        )
        rows = await self._uow.session.execute(
            select(
                identity_table.c.id,
                columns.kind,
                columns.list_id,
                columns.crm_id,
                columns.ambiguous,
            )
            .select_from(identity_table)
            .where(identity_table.c.id.in_(task_ids))
        )
        return {
            task_id: (kind, list_id, crm_id, ambiguous)
            for task_id, kind, list_id, crm_id, ambiguous in rows
        }

    async def set_task_list_order(
        self, relation: RelationDefinition, list_id: UUID, order: tuple[UUID, ...]
    ) -> None:
        require_structural_scope(self._uow.session)
        table = self._registry.query_tables(self._uow.session).relation(relation)
        ranks = values(
            column("task", Uuid(as_uuid=True)), column("rank", BigInteger), name="ranks"
        ).data([(task, (index + 1) * RANK_STEP) for index, task in enumerate(order)])
        await self._uow.session.execute(
            update(table)
            .where(
                table.c.target_id == list_id,
                table.c.source_id == ranks.c.task,
                table.c.manual_rank.is_distinct_from(ranks.c.rank),
            )
            .values(manual_rank=ranks.c.rank)
        )

    async def current(self, endpoint: RelationEndpoint) -> tuple[RecordReference, ...]:
        """Read the complete current endpoint value under the relation lock."""
        if not endpoint.many:
            item = await self.current_to_one(endpoint)
            return () if item is None else (item,)
        statement = await self._endpoint_rows(endpoint)
        rows = (await self._uow.session.execute(statement)).mappings().all()
        result: list[RecordReference] = []
        for row in rows:
            if endpoint.reverse:
                object_key, record_id = endpoint.relation.source.key, row["source_id"]
            else:
                if "target_object_id" in row:
                    object_key = next(
                        item.key
                        for item in endpoint.relation.targets
                        if item.id == row["target_object_id"]
                    )
                else:
                    object_key = endpoint.relation.targets[0].key
                record_id = row["target_id"]
            result.append(RecordReference(object_key, record_id))
        return tuple(sorted(result))

    async def active_members_by_type(
        self,
        anchors: tuple[RecordReference, ...],
        scope: RelationFilterScope,
        target_key: str,
    ) -> dict[RecordReference, tuple[RecordReference, ...]]:
        """Bounded active membership of one target type, before row ACL."""
        catalogue = await self._registry.catalogue(self._uow.session)
        source = CalculationDataSource(
            self._uow.session, catalogue, registry=self._registry
        )
        step = PathStep(
            anchors[0].object_key,
            scope.field,
            target_key,
            scope.relation,
            scope.reverse,
            scope.relation.spec.target_many
            if scope.reverse
            else scope.relation.spec.source_many,
        )
        return await source.related_many(anchors, step)

    async def active_current(
        self, endpoint: RelationEndpoint, visibility: RowVisibility | None = None
    ) -> tuple[RecordReference, ...]:
        """Project active membership through the existing batch identity reader."""
        targets = (
            (endpoint.relation.source,)
            if endpoint.reverse
            else active_targets(endpoint.relation)
        )
        result: list[RecordReference] = []
        for definition in targets:
            identities = await self._records.identities(
                definition,
                RecordSelection(
                    related=RelatedTo(
                        endpoint.relation, endpoint.anchor, endpoint.reverse
                    ),
                    visibility=(visibility,) if visibility is not None else (),
                ),
            )
            result.extend(RecordReference(definition.key, item) for item in identities)
        return tuple(result)

    async def change(
        self, endpoint: RelationEndpoint, other: RecordReference, *, add: bool
    ) -> None:
        await self.change_many(endpoint, (other,), add=add)

    async def change_many(
        self,
        endpoint: RelationEndpoint,
        others: tuple[RecordReference, ...],
        *,
        add: bool,
    ) -> None:
        require_structural_scope(self._uow.session)
        relation = endpoint.relation
        await self._registry.catalogue(self._uow.session)
        tables = self._registry.query_tables(self._uow.session)
        table = tables.relation(relation)
        task_lists = relation.source.key == "Task" and relation.spec.key == "lists"
        if others and relation.source.key == "Task" and relation.spec.key == "contexts":
            lists = (await self.graph()).get("Task", "lists")
            columns = task_location_columns(lists, relation, tables)
            task_ids = {self.pair(endpoint, other)[0].record_id for other in others}
            await self._uow.session.execute(remember_task_location(task_ids, columns))
        for batch in batched(tuple(dict.fromkeys(others)), 100, strict=False):
            pairs = [self.pair(endpoint, other) for other in batch]
            values = [
                {"source_id": source.record_id, "target_id": target.record_id}
                | (
                    {"target_object_id": relation.target(target.object_key).id}
                    if "target_object_id" in table.c
                    else {}
                )
                for source, target in pairs
            ]
            if add:
                await self._require_unique_edges(
                    table, relation, values, task_lists=task_lists
                )
                statement = table.insert().values(values).returning(table)
            else:
                statement = (
                    delete(table)
                    .where(
                        or_(
                            *(
                                and_(
                                    *(
                                        table.c[key] == value
                                        for key, value in row.items()
                                    )
                                )
                                for row in values
                            )
                        )
                    )
                    .returning(table)
                )
            changed = (await self._uow.session.execute(statement)).mappings().all()
            if task_lists and changed:
                await self._clear_task_boards(
                    {row["source_id"] for row in changed}, relation.source
                )
                await self._uow.session.execute(
                    set_task_locations({row["source_id"] for row in changed}, "list")
                )
            if (
                changed
                and not add
                and relation.source.key == "Task"
                and relation.spec.key == "contexts"
            ):
                locations = await self.task_locations(
                    tuple({row["source_id"] for row in changed})
                )
                await self._clear_task_boards(
                    {
                        task_id
                        for task_id, location in locations.items()
                        if location[0] == "inbox"
                    },
                    relation.source,
                )
            if (
                changed
                and relation.source.key == "Task"
                and relation.spec.key == "assignee"
            ):
                await self._uow.session.execute(
                    delete(task_assignment_seen).where(
                        task_assignment_seen.c.task_id.in_(
                            [row["source_id"] for row in changed]
                        )
                    )
                )
            keys = tuple(values[0])
            changed_keys = {tuple(row[key] for key in keys) for row in changed}
            buffer = buffer_for(self._uow.session)
            if buffer is not None:
                for (source, target), row in zip(pairs, values, strict=True):
                    if tuple(row[key] for key in keys) in changed_keys:
                        buffer.relation(relation.id, source, target, added=add)

    async def _clear_task_boards(
        self, tasks: set[UUID], definition: ObjectDefinition
    ) -> None:
        if not any(field.key == "boardId" for field in definition.fields):
            return
        for task_id in sorted(tasks):
            task = await self._records.get(
                definition, task_id, include_archived=True, lock=True
            )
            if task is not None and task.values.get("boardId"):
                # The relation command advances the same locked identity once after
                # all edge changes. Keep placement and membership in one audit change.
                await self._records.update_values(
                    definition,
                    task.id,
                    {"boardId": None, "stageId": None},
                    task.version,
                    task.deleted_at,
                )

    async def _require_unique_edges(
        self,
        table: Table,
        relation: RelationDefinition,
        values: list[dict[str, UUID]],
        *,
        task_lists: bool,
    ) -> None:
        for key, unique in (
            ("source_id", task_lists or not relation.spec.source_many),
            ("target_id", not relation.spec.target_many),
        ):
            if not unique:
                continue
            ids = [value[key] for value in values]
            occupied = (
                len(set(ids)) != len(ids)
                or await self._uow.session.scalar(
                    select(table.c[key]).where(table.c[key].in_(ids)).limit(1)
                )
                is not None
            )
            if occupied:
                raise RelationCardinalityConflictError(
                    relation.id, task_list=task_lists and key == "source_id"
                )

    async def bump_many(
        self, references: set[RecordReference], *, actor_id: UUID | None
    ) -> dict[RecordReference, RecordResult]:
        return await self._records.bump_locked_many(
            tuple(references), actor_id=actor_id
        )

    async def bump(
        self,
        reference: RecordReference,
        current: RecordResult,
        *,
        actor_id: UUID | None = None,
    ) -> RecordResult:
        definition = await self._registry.get(self._uow.session, reference.object_key)
        return await self._records.update_values(
            definition,
            reference.record_id,
            {},
            current.version + 1,
            current.deleted_at,
            actor_id=actor_id,
        )
