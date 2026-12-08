"""PostgreSQL persistence adapter for typed dynamic records."""

from collections.abc import Sequence
from dataclasses import replace
from datetime import UTC, datetime
from itertools import batched
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

from sqlalchemy import (
    Select,
    and_,
    func,
    literal,
    select,
    tuple_,
    update,
)
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.execution.context import current_context
from mp_crm.fields.generated import format_record_number, generate_record_uuid
from mp_crm.orm import SqlAlchemyUnitOfWork
from mp_crm.orm.calculations.operation_locks import (
    require_record_target,
    require_scalar_fields,
    require_scope,
    require_structural_scope,
)
from mp_crm.orm.execution.observer import record_change
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.locked_records import recall, remember
from mp_crm.orm.record_deletion import delete_record, drain_record_edges
from mp_crm.orm.record_fields import record_field_column
from mp_crm.orm.record_filter_compiler import (
    compile_record_filters,
    compile_record_search,
)
from mp_crm.orm.record_number_counters import (
    backfill_record_numbers,
    next_record_number,
)
from mp_crm.orm.record_retention import retention_job_key, retention_visibility
from mp_crm.orm.record_selection import selection_predicate, task_list_rank
from mp_crm.orm.relation_previews import ranked_relation_rows
from mp_crm.orm.task_resource_filter import effective_resource
from mp_crm.records.errors import fail_not_found
from mp_crm.records.filters import FilterNode
from mp_crm.records.lifecycle import TRASH_RETENTION, ExpiredTrash
from mp_crm.records.models import (
    FieldDefinition,
    ObjectDefinition,
    RecordResult,
    RelatedRecordPage,
    ScalarValue,
    SubtaskCounts,
)
from mp_crm.records.projection import RecordProjection
from mp_crm.records.query import RecordQueryPlan
from mp_crm.records.registry import Registry
from mp_crm.records.selection import (
    RecordSelection,
    RelatedToBatch,
    RelationFilterScope,
    RowVisibility,
)
from mp_crm.records.storage import identity_table, objects_table, task_workspace_order
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference

if TYPE_CHECKING:
    from sqlalchemy import Table
    from sqlalchemy.sql.elements import ColumnElement, Label


def _scalar_order(
    table: Table, field: str, direction: str
) -> tuple[ColumnElement[object], ColumnElement[object]]:
    column = record_field_column(table, field)
    ordered = column.asc() if direction == "asc" else column.desc()
    return ordered.nulls_last(), identity_table.c.id.asc()


def _record_result(definition: ObjectDefinition, row: RowMapping) -> RecordResult:
    return RecordResult(
        definition.key,
        row["id"],
        row["version"],
        row["created_at"],
        row["updated_at"],
        row["deleted_at"],
        {
            field.key: row[field.key]
            for field in definition.fields
            if not field.archived
            and field.type not in {"relation", "relation_many"}
            and field.key in row
        },
        created_by=row["created_by_user_id"],
        updated_by=row["updated_by_user_id"],
    )


class RecordRepository:
    """Execute record SQL inside the caller-owned SQLAlchemy UoW."""

    def __init__(self, unit_of_work: SqlAlchemyUnitOfWork, registry: Registry) -> None:
        self._unit_of_work = unit_of_work
        self._registry = registry

    @property
    def session(self) -> AsyncSession:
        """Expose the active session to sibling persistence adapters."""
        return self._unit_of_work.session

    async def clock(self) -> datetime:
        """Use the database clock for retention, independent of host clock skew."""
        value = await self.session.scalar(select(func.clock_timestamp()))
        if not isinstance(value, datetime):
            message = "Record retention clock is unavailable"
            raise TypeError(message)
        return value

    async def task_resource_matches(
        self,
        scope: RelationFilterScope,
        resource_id: UUID,
        task_id: UUID | None,
        board_id: str | None,
        *,
        requested: bool | None,
    ) -> bool:
        predicate = effective_resource(
            scope,
            resource_id,
            literal(task_id),
            literal(board_id),
            requested=requested,
            tables=self._registry.query_tables(self.session),
        )
        return bool(await self.session.scalar(select(predicate)))

    async def lock_trash_ids(
        self, definition: ObjectDefinition, selection: RecordSelection
    ) -> tuple[UUID, ...]:
        """Freeze authorized trash membership before unlinking the first row."""
        statement = (
            select(identity_table.c.id)
            .where(
                identity_table.c.object_id == definition.id,
                identity_table.c.deleted_at.is_not(None),
                selection_predicate(
                    definition,
                    selection,
                    tables=self._registry.query_tables(self.session),
                ),
            )
            .order_by(identity_table.c.id)
            .with_for_update(of=identity_table)
        )
        return tuple(await self.session.scalars(statement))

    async def expired_trash(
        self, definitions: tuple[ObjectDefinition, ...], *, limit: int
    ) -> tuple[ExpiredTrash, ...]:
        """Bounded candidates only; the final owner rechecks under its record lock."""
        keys = {
            item.id: item.key for item in definitions if item.persistence == "physical"
        }
        rows = await self.session.execute(
            select(
                identity_table.c.object_id,
                identity_table.c.id,
                identity_table.c.deleted_at,
            )
            .where(
                identity_table.c.object_id.in_(keys),
                identity_table.c.deleted_at <= await self.clock() - TRASH_RETENTION,
                ~select(jobs.c.id)
                .where(
                    jobs.c.dedupe_key
                    == retention_job_key(
                        identity_table.c.id, identity_table.c.deleted_at
                    )
                )
                .exists(),
            )
            .order_by(identity_table.c.deleted_at, identity_table.c.id)
            .limit(limit)
        )
        return tuple(
            ExpiredTrash(keys[row.object_id], row.object_id, row.id, row.deleted_at)
            for row in rows
        )

    async def retention_visibility(
        self,
        definition: ObjectDefinition,
        record_id: UUID,
        operation_id: UUID,
        visibility: RowVisibility,
        *,
        removed: bool,
    ) -> tuple[bool, tuple[UUID, UUID] | None]:
        return await retention_visibility(
            self.session,
            definition,
            record_id,
            operation_id,
            visibility,
            removed=removed,
        )

    async def next_untitled_number(
        self, definition: ObjectDefinition, *, allocate: bool = False
    ) -> int:
        """Read or atomically advance the object counter in the caller's UoW."""
        if allocate:
            require_scope(self.session, definition.key, write=True)
            number = await self.session.scalar(
                update(objects_table)
                .where(objects_table.c.id == definition.id)
                .values(untitled_counter=objects_table.c.untitled_counter + 1)
                .returning(objects_table.c.untitled_counter)
            )
        else:
            number = await self.session.scalar(
                select(objects_table.c.untitled_counter + 1).where(
                    objects_table.c.id == definition.id
                )
            )
        if not isinstance(number, int):
            message = "Object title counter is unavailable"
            raise TypeError(message)
        return number

    async def generate_values(
        self,
        definition: ObjectDefinition,
        values: dict[str, ScalarValue],
        allocations: dict[str, str],
    ) -> None:
        require_scope(self.session, definition.key, write=True)
        for field in sorted(definition.fields, key=lambda item: item.id):
            if field.archived:
                continue
            reserved = allocations.get(str(field.id))
            if field.type == "uuid":
                values[field.key] = reserved or generate_record_uuid(field)
            elif field.type == "auto_number":
                number = (
                    int(reserved)
                    if reserved is not None
                    else await next_record_number(self.session, field)
                )
                values[field.key] = format_record_number(field, number)

    async def generated_fill_page(
        self,
        definition: ObjectDefinition,
        field: FieldDefinition,
        *,
        after: tuple[datetime, UUID] | None,
        limit: int,
    ) -> tuple[tuple[tuple[RecordResult, str], ...], bool]:
        require_scope(self.session, definition.key, write=True)
        require_structural_scope(self.session)
        table = await self._registry.table(self.session, definition)
        order = (identity_table.c.created_at, identity_table.c.id)
        statement = (
            select(
                identity_table,
                *[column for column in table.c if column.key != "record_id"],
            )
            .join(table, table.c.record_id == identity_table.c.id)
            .where(
                identity_table.c.object_id == definition.id,
                table.c[field.key].is_(None),
            )
            .order_by(*order)
            .limit(limit + 1)
            .with_for_update(of=identity_table)
        )
        if after is not None:
            statement = statement.where(tuple_(*order) > tuple_(*after))
        rows = (await self.session.execute(statement)).mappings().all()
        records = tuple(_record_result(definition, row) for row in rows[:limit])
        if field.type == "uuid":
            values = tuple(generate_record_uuid(field) for _ in records)
        elif records:
            numbers = await backfill_record_numbers(self.session, field, len(records))
            values = tuple(format_record_number(field, number) for number in numbers)
        else:
            values = ()
        for record in records:
            remember(self.session, definition, record)
        return tuple(zip(records, values, strict=True)), len(rows) <= limit

    async def delete(
        self,
        definition: ObjectDefinition,
        record: RecordResult,
    ) -> None:
        require_scope(self.session, definition.key, write=True)
        require_structural_scope(self.session)
        await delete_record(
            self.session,
            definition,
            record,
            table=await self._registry.table(self.session, definition),
        )

    async def drain_edges(
        self,
        definition: ObjectDefinition,
        record: RecordResult,
        graph: RelationGraph,
        limit: int,
    ) -> int:
        require_scope(self.session, definition.key, write=True)
        require_structural_scope(self.session)
        await self._registry.catalogue(self.session)
        return await drain_record_edges(
            self.session,
            definition,
            record,
            graph,
            limit=limit,
            actor_id=current_context().effective_user_id,
            tables=self._registry.query_tables(self.session),
        )

    async def import_timestamps(
        self,
        definition: ObjectDefinition,
        record_id: UUID,
        timestamps: tuple[datetime | None, datetime | None],
    ) -> None:
        require_scope(self.session, definition.key, write=True)
        require_structural_scope(self.session)
        before = await self.get(definition, record_id)
        if before is None:
            fail_not_found("Imported record was not found")
        created, updated = timestamps
        after = replace(
            before,
            created_at=created or min(before.created_at, updated or before.created_at),
            updated_at=updated or max(before.updated_at, created or before.updated_at),
        )
        await self.session.execute(
            identity_table.update()
            .where(
                identity_table.c.id == record_id,
                identity_table.c.object_id == definition.id,
            )
            .values(created_at=after.created_at, updated_at=after.updated_at)
        )
        record_change(self.session, definition.id, before, after)

    async def create(
        self,
        definition: ObjectDefinition,
        values: dict[str, ScalarValue],
        *,
        actor_id: UUID | None = None,
        record_id: UUID | None = None,
        imported_timestamps: tuple[datetime | None, datetime | None] | None = None,
    ) -> RecordResult:
        """Insert the identity and typed row atomically in the active transaction."""
        require_scope(self.session, definition.key, write=True)
        require_structural_scope(self.session)
        record_id, now = record_id or uuid4(), datetime.now(UTC)
        created, updated = imported_timestamps or (None, None)
        created_at = created or min(now, updated or now)
        updated_at = updated or max(now, created or now)
        session = self._unit_of_work.session
        table = await self._registry.table(session, definition)
        identity = (
            identity_table.insert()
            .values(
                id=record_id,
                object_id=definition.id,
                version=1,
                created_at=created_at,
                updated_at=updated_at,
                deleted_at=None,
                created_by_user_id=actor_id,
                updated_by_user_id=actor_id,
            )
            .returning(identity_table.c.id)
            .cte("new_identity")
        )
        await session.execute(
            table.insert().from_select(
                ["record_id", *values],
                select(
                    identity.c.id,
                    *(
                        literal(value, type_=table.c[key].type)
                        for key, value in values.items()
                    ),
                ),
            )
        )
        result = RecordResult(
            definition.key,
            record_id,
            1,
            created_at,
            updated_at,
            None,
            values,
            created_by=actor_id,
            updated_by=actor_id,
        )
        record_change(session, definition.id, None, result)
        return result

    async def get(  # noqa: PLR0913 - existing read/lock contract plus optional projection
        self,
        definition: ObjectDefinition,
        record_id: UUID,
        *,
        include_archived: bool = False,
        lock: bool = False,
        selection: RecordSelection | None = None,
        projection: RecordProjection | None = None,
    ) -> RecordResult | None:
        """Read one object-scoped record, optionally locking identity for a mutation."""
        if lock:
            require_record_target(
                self.session, RecordReference(definition.key, record_id)
            )
            if selection is None and projection is None:
                cached = recall(self.session, definition, record_id)
                if cached is not None:
                    return (
                        cached
                        if include_archived or cached.deleted_at is None
                        else None
                    )
        table = await self._registry.table(self.session, definition)
        statement = (
            select(
                identity_table,
                *(table.c[key] for key in projection.stored_keys(definition))
                if projection is not None
                else table.c,
            )
            .join(table, table.c.record_id == identity_table.c.id)
            .where(
                and_(
                    identity_table.c.id == record_id,
                    identity_table.c.object_id == definition.id,
                    selection_predicate(
                        definition,
                        selection,
                        tables=self._registry.query_tables(self.session),
                    ),
                )
            )
        )
        if not include_archived and not (selection and selection.trashed_only):
            statement = statement.where(identity_table.c.deleted_at.is_(None))
        if lock:
            statement = statement.with_for_update(of=identity_table)
        row = (
            (await self._unit_of_work.session.execute(statement))
            .mappings()
            .one_or_none()
        )
        if row is None:
            return None
        result = _record_result(definition, row)
        if lock and projection is None:
            remember(self.session, definition, result)
        return result

    async def locked_many(
        self, definition: ObjectDefinition, record_ids: tuple[UUID, ...]
    ) -> tuple[RecordResult, ...]:
        """Read full raw rows in identity order under the declared mutation scope."""
        require_scope(self.session, definition.key)
        for record_id in record_ids:
            require_record_target(
                self.session, RecordReference(definition.key, record_id)
            )
        table = await self._registry.table(self.session, definition)
        rows = (
            await self.session.execute(
                select(identity_table, table)
                .join(table, table.c.record_id == identity_table.c.id)
                .where(
                    identity_table.c.object_id == definition.id,
                    identity_table.c.id.in_(record_ids),
                )
                .order_by(identity_table.c.id)
                .with_for_update(of=identity_table)
            )
        ).mappings()
        result = tuple(_record_result(definition, row) for row in rows)
        for row in result:
            remember(self.session, definition, row)
        return result

    async def bump_locked_many(
        self, references: tuple[RecordReference, ...], *, actor_id: UUID | None
    ) -> dict[RecordReference, RecordResult]:
        """Advance locked identities together, retaining raw audit state before DML."""
        require_structural_scope(self.session)
        before: dict[UUID, tuple[ObjectDefinition, RecordResult]] = {}
        for reference in sorted(set(references)):
            definition = await self._registry.get(self.session, reference.object_key)
            require_scope(self.session, definition.key, write=True)
            row = await self.get(
                definition, reference.record_id, lock=True, include_archived=True
            )
            if row is None:
                raise AssertionError
            before[row.id] = (definition, row)
        result: dict[RecordReference, RecordResult] = {}
        values: dict[str, object] = {
            "version": identity_table.c.version + 1,
            "updated_at": datetime.now(UTC),
        }
        if actor_id is not None:
            values["updated_by_user_id"] = actor_id
        for ids in batched(tuple(before), 100, strict=False):
            identities = (
                (
                    await self.session.execute(
                        update(identity_table)
                        .where(identity_table.c.id.in_(ids))
                        .values(**values)
                        .returning(identity_table)
                    )
                )
                .mappings()
                .all()
            )
            if len(identities) != len(ids):
                raise AssertionError
            for identity in identities:
                definition, old = before[identity["id"]]
                current = replace(
                    old,
                    version=identity["version"],
                    updated_at=identity["updated_at"],
                    updated_by=identity["updated_by_user_id"],
                )
                record_change(self.session, definition.id, old, current)
                result[RecordReference(definition.key, current.id)] = current
        # Later UPDATE batches invalidate earlier snapshots. Publish only after
        # all writes so every returned snapshot represents the final locked state.
        for reference, current in result.items():
            remember(self.session, before[reference.record_id][0], current)
        return result

    async def list(  # noqa: PLR0913
        self,
        definition: ObjectDefinition,
        limit: int,
        offset: int,
        *,
        filters: Sequence[FilterNode] = (),
        selection: RecordSelection | None = None,
        sort_field: str | None = None,
        sort_direction: str = "asc",
        search: str | None = None,
        search_fields: Sequence[str] = (),
        projection: RecordProjection | None = None,
    ) -> list[RecordResult]:
        """Read active records in stable creation order."""
        table = await self._registry.table(self.session, definition)
        filter_conditions = compile_record_filters(
            table=table,
            filters=filters,
            selection=selection,
            tables=self._registry.query_tables(self.session),
        )
        conditions = [
            identity_table.c.object_id == definition.id,
            identity_table.c.deleted_at.is_not(None)
            if selection and selection.trashed_only
            else identity_table.c.deleted_at.is_(None),
            *filter_conditions,
            selection_predicate(
                definition, selection, tables=self._registry.query_tables(self.session)
            ),
        ]
        search_condition = compile_record_search(
            table=table, fields=search_fields, search=search
        )
        if search_condition is not None:
            conditions.append(search_condition)
        if selection is not None and selection.id_order:
            order_clause = (identity_table.c.id,)
        elif sort_field is None:
            order_clause = (identity_table.c.created_at, identity_table.c.id)
            workspace = selection.task_workspace if selection else None
            if workspace and workspace.list_id is not None:
                rank = task_list_rank(
                    workspace, self._registry.query_tables(self.session)
                )
                order_clause = (
                    rank.scalar_subquery().asc().nulls_last(),
                    *order_clause,
                )
            elif definition.key == "Task" and not (
                selection and selection.trashed_only
            ):
                rank = (
                    select(task_workspace_order.c.rank)
                    .where(task_workspace_order.c.task_id == identity_table.c.id)
                    .correlate(identity_table)
                )
                order_clause = (
                    rank.scalar_subquery().asc().nulls_last(),
                    *order_clause,
                )
        else:
            order_clause = _scalar_order(table, sort_field, sort_direction)
        statement = (
            select(
                identity_table,
                *(table.c[key] for key in projection.stored_keys(definition))
                if projection is not None
                else table.c,
            )
            .join(table, table.c.record_id == identity_table.c.id)
            .where(and_(*conditions))
            .order_by(*order_clause)
            .limit(limit)
        )
        if selection is None or not selection.id_order:
            statement = statement.offset(offset)
        rows = (await self._unit_of_work.session.execute(statement)).mappings()
        return [_record_result(definition, row) for row in rows]

    async def visible_ids(
        self,
        definition: ObjectDefinition,
        record_ids: tuple[UUID, ...],
        selection: RecordSelection,
        *,
        include_archived: bool = False,
    ) -> set[UUID]:
        """Check only row identities, without loading or calculating record fields."""
        statement = await self._visible_identity_statement(
            definition, record_ids, selection, include_archived=include_archived
        )
        return set((await self.session.execute(statement)).scalars())

    async def lock_versions(
        self,
        definition: ObjectDefinition,
        record_ids: tuple[UUID, ...],
        selection: RecordSelection,
        *,
        include_archived: bool,
    ) -> dict[UUID, int]:
        require_scope(self.session, definition.key, write=True)
        for record_id in record_ids:
            require_record_target(
                self.session, RecordReference(definition.key, record_id)
            )
        statement = await self._visible_identity_statement(
            definition, record_ids, selection, include_archived=include_archived
        )
        rows = await self.session.execute(
            statement.add_columns(identity_table.c.version)
            .order_by(identity_table.c.id)
            .with_for_update(of=identity_table)
        )
        return dict(rows.all())

    async def _visible_identity_statement(
        self,
        definition: ObjectDefinition,
        record_ids: tuple[UUID, ...],
        selection: RecordSelection,
        *,
        include_archived: bool,
    ) -> Select[UUID]:
        table = await self._registry.table(self.session, definition)
        return (
            select(identity_table.c.id)
            .join(table, table.c.record_id == identity_table.c.id)
            .where(
                identity_table.c.object_id == definition.id,
                *(
                    (identity_table.c.deleted_at.is_(None),)
                    if not include_archived
                    else ()
                ),
                identity_table.c.id.in_(record_ids),
                selection_predicate(
                    definition,
                    selection,
                    tables=self._registry.query_tables(self.session),
                ),
            )
        )

    async def identities(
        self,
        definition: ObjectDefinition,
        selection: RecordSelection,
        *,
        filters: Sequence[FilterNode] = (),
        search: str | None = None,
        search_fields: Sequence[str] = (),
    ) -> tuple[UUID, ...]:
        """Complete identity baseline without values, label hydration or count."""
        rows = await self.identity_versions(
            RecordQueryPlan(
                definition, selection, tuple(filters), search, tuple(search_fields)
            )
        )
        return tuple(identity for identity, _ in rows)

    async def identity_versions(
        self, query: RecordQueryPlan
    ) -> tuple[tuple[UUID, int], ...]:
        definition, selection = query.definition, query.selection
        table = await self._registry.table(self.session, definition)
        search_condition = compile_record_search(
            table=table, fields=query.search_fields, search=query.search
        )
        order = (
            _scalar_order(table, query.sort_field, query.sort_direction)
            if query.sort_field
            else (identity_table.c.created_at, identity_table.c.id)
        )
        statement = (
            select(identity_table.c.id, identity_table.c.version)
            .join(table, table.c.record_id == identity_table.c.id)
            .where(
                identity_table.c.object_id == definition.id,
                identity_table.c.deleted_at.is_(None),
                selection_predicate(
                    definition,
                    selection,
                    tables=self._registry.query_tables(self.session),
                ),
                *compile_record_filters(
                    table=table,
                    filters=query.filters,
                    selection=selection,
                    tables=self._registry.query_tables(self.session),
                ),
                *((search_condition,) if search_condition is not None else ()),
            )
            .order_by(*order)
        )
        return tuple((row[0], row[1]) for row in await self.session.execute(statement))

    async def matching_many(
        self, queries: tuple[RecordQueryPlan, ...], record_ids: tuple[UUID, ...]
    ) -> tuple[frozenset[UUID], ...]:
        """Evaluate bounded predicate columns over one identity selection."""
        definition = queries[0].definition
        table = await self._registry.table(self.session, definition)
        predicates: list[Label[bool]] = []
        for index, query in enumerate(queries):
            search = compile_record_search(
                table=table, fields=query.search_fields, search=query.search
            )
            predicates.append(
                and_(
                    selection_predicate(
                        definition,
                        query.selection,
                        tables=self._registry.query_tables(self.session),
                    ),
                    *compile_record_filters(
                        table=table,
                        filters=query.filters,
                        selection=query.selection,
                        tables=self._registry.query_tables(self.session),
                    ),
                    *((search,) if search is not None else ()),
                ).label(f"match_{index}")
            )
        statement = (
            select(identity_table.c.id, *predicates)
            .join(table, table.c.record_id == identity_table.c.id)
            .where(
                identity_table.c.object_id == definition.id,
                identity_table.c.deleted_at.is_(None),
                identity_table.c.id.in_(record_ids),
            )
        )
        matched: list[set[UUID]] = [set() for _ in queries]
        for row in await self.session.execute(statement):
            for index, ids in enumerate(matched):
                if row[index + 1]:
                    ids.add(row[0])
        return tuple(frozenset(ids) for ids in matched)

    async def subtask_counts(
        self,
        related: RelatedToBatch,
        selection: RecordSelection,
    ) -> dict[UUID, SubtaskCounts]:
        definition = related.relation.source
        task = await self._registry.table(self.session, definition)
        tables = self._registry.query_tables(self.session)
        parent = tables.relation(related.relation)
        statement = (
            select(
                parent.c.target_id,
                func.count(),
                func.count().filter(task.c.completed.is_(True)),
            )
            .select_from(
                parent.join(
                    identity_table, identity_table.c.id == parent.c.source_id
                ).join(task, task.c.record_id == identity_table.c.id)
            )
            .where(
                parent.c.target_id.in_(
                    tuple(anchor.record_id for anchor in related.anchors)
                ),
                identity_table.c.object_id == definition.id,
                identity_table.c.deleted_at.is_(None),
                selection_predicate(definition, selection, tables=tables),
            )
            .group_by(parent.c.target_id)
        )
        return {
            parent_id: SubtaskCounts(total, completed)
            for parent_id, total, completed in await self.session.execute(statement)
        }

    async def related_previews(
        self,
        definition: ObjectDefinition,
        related: RelatedToBatch,
        limit: int,
        selection: RecordSelection | None,
        projection: RecordProjection | None = None,
    ) -> dict[UUID, RelatedRecordPage]:
        target = await self._registry.table(self.session, definition)
        ranked = ranked_relation_rows(
            definition,
            related,
            selection,
            projection,
            target=target,
            tables=self._registry.query_tables(self.session),
        )
        statement = (
            select(ranked)
            .where(ranked.c.preview_row_number <= limit)
            .order_by(ranked.c.preview_anchor_id, ranked.c.preview_row_number)
        )
        rows = (await self.session.execute(statement)).mappings()
        items: dict[UUID, list[RecordResult]] = {
            anchor.record_id: [] for anchor in related.anchors
        }
        totals: dict[UUID, int] = dict.fromkeys(items, 0)
        for row in rows:
            anchor_id: UUID = row["preview_anchor_id"]
            items[anchor_id].append(_record_result(definition, row))
            totals[anchor_id] = int(row["preview_total"])
        return {
            anchor_id: RelatedRecordPage(tuple(page), totals[anchor_id])
            for anchor_id, page in items.items()
        }

    async def count(  # noqa: PLR0913 - existing query plus archive-aware ACL existence
        self,
        definition: ObjectDefinition,
        *,
        filters: Sequence[FilterNode] = (),
        search: str | None = None,
        search_fields: Sequence[str] = (),
        selection: RecordSelection | None = None,
        include_archived: bool = False,
    ) -> int:
        """Count active records matching all provided filters."""
        table = await self._registry.table(self.session, definition)
        filter_conditions = compile_record_filters(
            table=table,
            filters=filters,
            selection=selection,
            tables=self._registry.query_tables(self.session),
        )
        conditions = [
            identity_table.c.object_id == definition.id,
            *filter_conditions,
            selection_predicate(
                definition, selection, tables=self._registry.query_tables(self.session)
            ),
        ]
        if not include_archived and not (selection and selection.trashed_only):
            conditions.append(identity_table.c.deleted_at.is_(None))
        search_condition = compile_record_search(
            table=table, fields=search_fields, search=search
        )
        if search_condition is not None:
            conditions.append(search_condition)
        statement = (
            select(func.count())
            .select_from(
                identity_table.join(table, table.c.record_id == identity_table.c.id)
            )
            .where(and_(*conditions))
        )
        result = await self._unit_of_work.session.execute(statement)
        return int(result.scalar_one())

    async def update_values(  # noqa: PLR0913 - persistence update contract
        self,
        definition: ObjectDefinition,
        record_id: UUID,
        values: dict[str, ScalarValue],
        version: int,
        deleted_at: datetime | None,
        *,
        actor_id: UUID | None = None,
    ) -> RecordResult:
        """Persist one already-validated mutation and exactly one version bump."""
        require_scope(self.session, definition.key, write=True)
        require_record_target(self.session, RecordReference(definition.key, record_id))
        require_scalar_fields(self.session, frozenset(values))
        before = await self.get(definition, record_id, include_archived=True, lock=True)
        if before is None:
            raise AssertionError
        if before.deleted_at != deleted_at:
            require_structural_scope(self.session)
        now = datetime.now(UTC)
        table = await self._registry.table(self.session, definition)
        current_values = before.values
        identity_values: dict[str, object] = {
            "version": version,
            "updated_at": now,
            "deleted_at": deleted_at,
        }
        if actor_id is not None:
            identity_values["updated_by_user_id"] = actor_id
        identity_update = (
            update(identity_table)
            .where(identity_table.c.id == record_id)
            .values(**identity_values)
            .returning(identity_table)
        )
        if values:
            # Both physical tables represent one logical row. Returning both
            # versions in one statement also preserves database-generated fields.
            identity_row = identity_update.cte("updated_identity")
            typed_row = (
                update(table)
                .where(table.c.record_id == identity_row.c.id)
                .values(**values)
                .returning(table)
                .cte("updated_values")
            )
            fields = [
                field.key
                for field in definition.fields
                if not field.archived
                and field.type not in {"relation", "relation_many"}
            ]
            statement = select(
                identity_row, *(typed_row.c[key] for key in fields)
            ).join_from(
                identity_row, typed_row, typed_row.c.record_id == identity_row.c.id
            )
            identity = (await self.session.execute(statement)).mappings().one()
            current_values = {key: identity[typed_row.c[key]] for key in fields}
        else:
            identity = (await self.session.execute(identity_update)).mappings().one()
        result = RecordResult(
            definition.key,
            identity["id"],
            identity["version"],
            identity["created_at"],
            identity["updated_at"],
            identity["deleted_at"],
            current_values,
            created_by=identity["created_by_user_id"],
            updated_by=identity["updated_by_user_id"],
        )
        record_change(self.session, definition.id, before, result)
        remember(self.session, definition, result)
        return result
