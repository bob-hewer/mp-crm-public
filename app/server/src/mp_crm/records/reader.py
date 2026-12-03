"""Application query service for active dynamic records."""

from collections.abc import Sequence
from dataclasses import replace
from uuid import UUID

from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.calculations.record_hook import require_runtime
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.errors import fail_not_found, fail_value
from mp_crm.records.filters import normalize_search, parse_filters
from mp_crm.records.models import (
    ObjectDefinition,
    RecordResult,
    RelatedRecordPage,
    SubtaskCounts,
)
from mp_crm.records.operation_scope import record_operation, record_target
from mp_crm.records.projection import RecordProjection
from mp_crm.records.query import RecordQueryPlan, validate_page, validate_sort
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.selection import (
    RecordSelection,
    RelatedToBatch,
    RelationFilterScope,
    RowVisibility,
)
from mp_crm.relations.models import RecordReference

MAX_MATCHING_PLANS = 512


def _requires_virtual_values(
    definition: ObjectDefinition, projection: RecordProjection | None
) -> bool:
    return any(
        field.virtual
        and not field.archived
        and (projection is None or field.id in projection.field_ids)
        for field in definition.fields
    )


def _stored_projection(
    definition: ObjectDefinition,
    projection: RecordProjection | None,
    *,
    requires_virtual: bool,
) -> RecordProjection | None:
    if projection is not None:
        projection.stored_keys(definition)
    # Requested virtual outputs retain canonical evaluation and its complete
    # inputs. Stored-only projections do not trigger unrelated virtual reads.
    return None if requires_virtual else projection


def _requested_outputs(
    definition: ObjectDefinition, projection: RecordProjection | None
) -> frozenset[str] | None:
    return (
        None
        if projection is None
        else frozenset(
            field.key for field in definition.fields if field.id in projection.field_ids
        )
    )


class RecordReader:
    """Read via the applied registry and shared repository without source files."""

    def __init__(
        self,
        unit_of_work: IUnitOfWork,
        registry: Registry,
        repository: RecordRepository,
        *,
        calculations: ICalculationRuntime | None = None,
    ) -> None:
        self._unit_of_work, self._registry, self._repository = (
            unit_of_work,
            registry,
            repository,
        )

        self._calculations = calculations

    async def task_resource_matches(
        self,
        scope: RelationFilterScope,
        resource_id: UUID,
        task_id: UUID | None,
        board_id: str | None,
        *,
        requested: bool | None,
    ) -> bool:
        async def operation() -> bool:
            return await self._repository.task_resource_matches(
                scope, resource_id, task_id, board_id, requested=requested
            )

        with record_operation(
            frozenset({"Task", "Occupancy", "Booking", scope.relation.targets[0].key})
        ):
            return await self._unit_of_work.execute(operation, read=True)

    async def retention_visibility(
        self,
        object_key: str,
        record_id: UUID,
        operation_id: UUID,
        visibility: RowVisibility,
        *,
        removed: bool,
    ) -> tuple[bool, tuple[UUID, UUID] | None]:
        async def operation() -> tuple[bool, tuple[UUID, UUID] | None]:
            definition = await self._registry.get(self._repository.session, object_key)
            return await self._repository.retention_visibility(
                definition, record_id, operation_id, visibility, removed=removed
            )

        return await self._unit_of_work.execute(operation, read=True)

    async def next_untitled_number(self, object_key: str) -> int:
        async def operation() -> int:
            definition = await self._registry.get(self._repository.session, object_key)
            if definition.field(definition.title_field).computed:
                fail_value("Computed titles have no generated name")
            return await self._repository.next_untitled_number(definition)

        with record_operation(frozenset({object_key})):
            return await self._unit_of_work.execute(operation, read=True)

    async def get(  # noqa: PLR0913 - existing read/lock contract plus optional projection
        self,
        object_key: str,
        record_id: UUID,
        *,
        selection: RecordSelection | None = None,
        include_archived: bool = False,
        lock: bool = False,
        projection: RecordProjection | None = None,
    ) -> RecordResult:
        """Get one active object-scoped record."""

        async def operation() -> RecordResult:
            definition = await self._registry.get(self._repository.session, object_key)
            requires_virtual = _requires_virtual_values(definition, projection)
            selected = _stored_projection(
                definition, projection, requires_virtual=requires_virtual
            )
            result = await self._repository.get(
                definition,
                record_id,
                selection=selection,
                include_archived=include_archived,
                lock=lock,
                projection=selected,
            )
            if result is None:
                fail_not_found(f"Record '{record_id}' was not found for '{object_key}'")
            if self._calculations is None or not requires_virtual:
                if requires_virtual:
                    require_runtime([definition], None)
                return (
                    result
                    if self._calculations is None
                    else (await self._calculations.pending((result,)))[0]
                )
            return (
                await self._calculations.read(
                    (result,),
                    raw_definition=definition,
                    outputs=_requested_outputs(definition, projection),
                )
            )[0]

        with (
            record_operation(frozenset({object_key})),
            record_target(RecordReference(object_key, record_id)),
        ):
            return await self._unit_of_work.execute(operation, read=not lock)

    async def list(  # noqa: PLR0913
        self,
        object_key: str,
        limit: int,
        offset: int,
        *,
        filters: Sequence[object] | None = None,
        selection: RecordSelection | None = None,
        sort_field: str | None = None,
        sort_direction: str = "asc",
        search: str | None = None,
        search_fields: tuple[str, ...] | None = None,
        projection: RecordProjection | None = None,
    ) -> list[RecordResult]:
        """List active records with bounded pagination."""
        validate_page(limit, offset)

        async def operation() -> list[RecordResult]:
            definition = await self._registry.get(self._repository.session, object_key)
            requires_virtual = _requires_virtual_values(definition, projection)
            selected = _stored_projection(
                definition, projection, requires_virtual=requires_virtual
            )
            parsed_filters = parse_filters(filters, definition)
            normalized_search = normalize_search(search)
            validate_sort(definition, sort_field, sort_direction)
            rows = await self._repository.list(
                definition,
                limit,
                offset,
                filters=parsed_filters,
                selection=selection,
                sort_field=sort_field,
                sort_direction=sort_direction,
                search=normalized_search,
                search_fields=(
                    tuple(
                        field.key
                        for field in definition.fields
                        if field.query_search and not field.archived
                    )
                    if search_fields is None
                    else search_fields
                ),
                projection=selected,
            )
            if self._calculations is None or not requires_virtual:
                if requires_virtual:
                    require_runtime([definition], None)
                return (
                    rows
                    if self._calculations is None
                    else list(await self._calculations.pending(rows))
                )
            return list(
                await self._calculations.read(
                    rows,
                    raw_definition=definition,
                    outputs=_requested_outputs(definition, projection),
                )
            )

        with record_operation(frozenset({object_key})):
            return await self._unit_of_work.execute(operation, read=True)

    async def _query_rows(
        self,
        query: RecordQueryPlan,
        limit: int,
        offset: int,
        projection: RecordProjection,
    ) -> tuple[RecordResult, ...]:
        definition = query.definition
        requires_virtual = _requires_virtual_values(definition, projection)
        rows = await self._repository.list(
            definition,
            limit,
            offset,
            filters=query.filters,
            selection=query.selection,
            sort_field=query.sort_field,
            sort_direction=query.sort_direction,
            search=query.search,
            search_fields=query.search_fields,
            projection=_stored_projection(
                definition, projection, requires_virtual=requires_virtual
            ),
        )
        if self._calculations is not None:
            rows = list(
                await self._calculations.read(
                    rows,
                    raw_definition=await self._registry.get(
                        self._repository.session, definition.key
                    ),
                    outputs=_requested_outputs(definition, projection),
                )
                if requires_virtual
                else await self._calculations.pending(rows)
            )
        elif requires_virtual:
            require_runtime([definition], None)
        keys = frozenset(projection.stored_keys(definition))
        return tuple(
            replace(
                row,
                values={key: value for key, value in row.values.items() if key in keys},
                pending_calculations=tuple(
                    key for key in row.pending_calculations if key in keys
                ),
            )
            for row in rows
        )

    async def page(
        self,
        query: RecordQueryPlan,
        limit: int,
        offset: int,
        projection: RecordProjection,
    ) -> tuple[tuple[RecordResult, ...], int]:
        """Read a bounded page and exact count from one authorized typed plan."""
        validate_page(limit, offset)

        async def operation() -> tuple[tuple[RecordResult, ...], int]:
            rows = await self._query_rows(query, limit, offset, projection)
            definition = query.definition
            total = await self._repository.count(
                definition,
                filters=query.filters,
                selection=query.selection,
                search=query.search,
                search_fields=query.search_fields,
            )
            return rows, total

        with record_operation(frozenset({query.definition.key})):
            return await self._unit_of_work.execute(operation, read=True)

    async def scan(
        self,
        query: RecordQueryPlan,
        limit: int,
        projection: RecordProjection,
        *,
        after_id: UUID | None = None,
    ) -> tuple[RecordResult, ...]:
        """Bounded UUID keyset read; no total, OFFSET or unrelated output fields."""
        validate_page(limit, 0)
        query = replace(
            query, selection=replace(query.selection, id_order=True, after_id=after_id)
        )
        with record_operation(frozenset({query.definition.key})):
            return await self._unit_of_work.execute(
                lambda: self._query_rows(query, limit, 0, projection), read=True
            )

    async def selection_snapshot(
        self, query: RecordQueryPlan
    ) -> tuple[tuple[UUID, int], ...]:
        with record_operation(frozenset({query.definition.key})):
            return await self._unit_of_work.execute(
                lambda: self._repository.identity_versions(query),
                read=True,
            )

    async def matching(
        self, query: RecordQueryPlan, record_ids: tuple[UUID, ...]
    ) -> tuple[UUID, ...]:
        """Bounded identity matching with the same typed AST and row restrictions."""
        if not record_ids:
            return ()
        validate_page(len(record_ids), 0)

        async def operation() -> tuple[UUID, ...]:
            return await self._repository.identities(
                query.definition,
                replace(query.selection, record_ids=record_ids),
                filters=query.filters,
                search=query.search,
                search_fields=query.search_fields,
            )

        with record_operation(frozenset({query.definition.key})):
            return await self._unit_of_work.execute(operation, read=True)

    async def matching_many(
        self, queries: tuple[RecordQueryPlan, ...], record_ids: tuple[UUID, ...]
    ) -> tuple[frozenset[UUID], ...]:
        if not queries or not record_ids:
            return tuple(frozenset() for _ in queries)
        validate_page(len(record_ids), 0)
        if len(queries) > MAX_MATCHING_PLANS or any(
            query.definition is not queries[0].definition for query in queries
        ):
            fail_value("Predicate batch requires at most 512 plans for one definition")

        async def operation() -> tuple[frozenset[UUID], ...]:
            return await self._repository.matching_many(queries, record_ids)

        with record_operation(frozenset({queries[0].definition.key})):
            return await self._unit_of_work.execute(operation, read=True)

    async def query_count(self, query: RecordQueryPlan) -> int:
        async def operation() -> int:
            return await self._repository.count(
                query.definition,
                filters=query.filters,
                selection=query.selection,
                search=query.search,
                search_fields=query.search_fields,
            )

        with record_operation(frozenset({query.definition.key})):
            return await self._unit_of_work.execute(operation, read=True)

    async def lock_versions(
        self,
        object_key: str,
        record_ids: tuple[UUID, ...],
        selection: RecordSelection,
        *,
        include_archived: bool,
    ) -> dict[UUID, int]:
        async def operation() -> dict[UUID, int]:
            definition = await self._registry.get(self._repository.session, object_key)
            return await self._repository.lock_versions(
                definition, record_ids, selection, include_archived=include_archived
            )

        with record_operation(frozenset({object_key})):
            return await self._unit_of_work.execute(operation)

    async def visible_ids(
        self,
        object_key: str,
        record_ids: tuple[UUID, ...],
        selection: RecordSelection,
        *,
        include_archived: bool = False,
    ) -> set[UUID]:
        if not record_ids:
            return set()

        async def operation() -> set[UUID]:
            definition = await self._registry.get(self._repository.session, object_key)
            return await self._repository.visible_ids(
                definition, record_ids, selection, include_archived=include_archived
            )

        with record_operation(frozenset({object_key})):
            return await self._unit_of_work.execute(operation, read=True)

    async def identities(
        self, object_key: str, selection: RecordSelection
    ) -> tuple[UUID, ...]:
        async def operation() -> tuple[UUID, ...]:
            definition = await self._registry.get(self._repository.session, object_key)
            return await self._repository.identities(definition, selection)

        with record_operation(frozenset({object_key})):
            return await self._unit_of_work.execute(operation, read=True)

    async def subtask_counts(
        self, related: RelatedToBatch, selection: RecordSelection
    ) -> dict[UUID, SubtaskCounts]:
        with record_operation(frozenset({related.relation.source.key})):
            return await self._unit_of_work.execute(
                lambda: self._repository.subtask_counts(related, selection), read=True
            )

    async def related_previews(
        self,
        object_key: str,
        related: RelatedToBatch,
        *,
        limit: int = 50,
        selection: RecordSelection | None = None,
        projection: RecordProjection | None = None,
    ) -> dict[UUID, RelatedRecordPage]:
        maximum_limit = 100
        if not 1 <= limit <= maximum_limit:
            fail_value("limit must be between 1 and 100")
        if not related.anchors:
            return {}
        anchor_keys = {anchor.object_key for anchor in related.anchors}
        if len(anchor_keys) != 1:
            fail_value("A relation preview group requires one anchor object type")
        if related.reverse:
            if object_key != related.relation.source.key:
                fail_value("Reverse relation targets must use the source object")
            related.relation.target(related.anchors[0].object_key)
        else:
            if anchor_keys != {related.relation.source.key}:
                fail_value("Forward relation anchors must use the source object")
            related.relation.target(object_key)

        async def operation() -> dict[UUID, RelatedRecordPage]:
            definition = await self._registry.get(self._repository.session, object_key)
            requires_virtual = _requires_virtual_values(definition, projection)
            selected = _stored_projection(
                definition, projection, requires_virtual=requires_virtual
            )
            pages = await self._repository.related_previews(
                definition, related, limit, selection, selected
            )
            calculations = self._calculations
            if calculations is None:
                if not requires_virtual:
                    return pages
                require_runtime([definition], None)
                raise AssertionError
            unique = {row.id: row for page in pages.values() for row in page.items}
            calculated = {
                row.id: row
                for row in (
                    await calculations.read(
                        tuple(unique.values()),
                        raw_definition=definition,
                        outputs=_requested_outputs(definition, projection),
                    )
                    if requires_virtual
                    else await calculations.pending(tuple(unique.values()))
                )
            }
            return {
                anchor_id: replace(
                    page, items=tuple(calculated[row.id] for row in page.items)
                )
                for anchor_id, page in pages.items()
            }

        with record_operation(frozenset({object_key})):
            return await self._unit_of_work.execute(operation, read=True)

    async def count(  # noqa: PLR0913 - existing query plus archive-aware ACL existence
        self,
        object_key: str,
        *,
        filters: Sequence[object] | None = None,
        search: str | None = None,
        search_fields: tuple[str, ...] | None = None,
        selection: RecordSelection | None = None,
        include_archived: bool = False,
    ) -> int:
        """Count active records matching the given filters."""

        async def operation() -> int:
            definition = await self._registry.get(self._repository.session, object_key)
            parsed_filters = parse_filters(filters, definition)
            normalized_search = normalize_search(search)
            return await self._repository.count(
                definition,
                filters=parsed_filters,
                search=normalized_search,
                search_fields=(
                    tuple(
                        field.key
                        for field in definition.fields
                        if field.query_search and not field.archived
                    )
                    if search_fields is None
                    else search_fields
                ),
                selection=selection,
                include_archived=include_archived,
            )

        with record_operation(frozenset({object_key})):
            return await self._unit_of_work.execute(operation, read=True)
