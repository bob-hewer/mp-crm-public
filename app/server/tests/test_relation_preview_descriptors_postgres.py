"""Preview target descriptors share the current Registry transaction owner only."""

from __future__ import annotations

import asyncio
import json
from collections import Counter
from dataclasses import dataclass, field
from time import perf_counter
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import Table, event, update
from sqlalchemy.engine.default import DefaultExecutionContext

from mp_crm.core.contracts import (
    ConcurrentUnitOfWorkError,
    InactiveUnitOfWorkError,
    NestedOperationFailedError,
)
from mp_crm.orm import query_tables as descriptors_module
from mp_crm.orm import relation_previews as preview_module
from mp_crm.orm.relations.tables import relation_query_table
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records import repository as repository_module
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.projection import RecordProjection
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.selection import RelatedToBatch
from mp_crm.records.storage import record_table
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_relation_descriptor_loading_postgres import (
    ANCHOR,
    DESCRIPTORS,
    ROWS,
    TARGET,
    documents,
)
from tests.test_relation_previews_batch_postgres import seed_edges

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy import MetaData
    from sqlalchemy.engine import Connection, ExecutionContext
    from sqlalchemy.ext.asyncio import AsyncSession
    from sqlalchemy.sql.selectable import Subquery

    from mp_crm.records.models import ObjectDefinition, RelatedRecordPage
    from mp_crm.records.selection import RecordSelection
    from mp_crm.relations.models import RelationDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
type Pages = dict[UUID, RelatedRecordPage]
PREVIEW_LIMIT = 50


@dataclass(frozen=True)
class Case:
    uow: SqlAlchemyUnitOfWork
    registry: Registry
    repository: RecordRepository
    anchors: tuple[RecordReference, ...]

    async def definition(self) -> ObjectDefinition:
        return await self.registry.get(self.uow.session, TARGET)

    async def page(
        self, *, definition: ObjectDefinition | None = None, key: str = DESCRIPTORS[0]
    ) -> Pages:
        catalogue = await self.registry.catalogue(self.uow.session)
        target = catalogue.objects[TARGET] if definition is None else definition
        projection = RecordProjection(target.id, frozenset({target.field("name").id}))
        return await self.repository.related_previews(
            target,
            RelatedToBatch(catalogue.relations.get(ANCHOR, key), self.anchors),
            PREVIEW_LIMIT,
            None,
            projection,
        )


async def prepare(harness: IdentityHarness) -> Case:
    await apply_test_definitions(harness, documents())
    writer = await harness.container.get(RecordWriter)
    anchors_list: list[RecordReference] = []
    for index in range(ROWS):
        row = await writer.create(ANCHOR, {"name": f"A{index}"})
        anchors_list.append(RecordReference(ANCHOR, row.id))
    anchors = tuple(anchors_list)
    target = await writer.create(TARGET, {"name": "Target"})
    pairs = tuple((anchor, RecordReference(TARGET, target.id)) for anchor in anchors)
    for key in DESCRIPTORS:
        await seed_edges(harness, ANCHOR, key, pairs)
    return Case(
        await harness.container.get(SqlAlchemyUnitOfWork),
        await harness.container.get(Registry),
        await harness.container.get(RecordRepository),
        anchors,
    )


@dataclass
class Trace:
    targets: list[Table] = field(default_factory=list[Table])
    edges: list[Table] = field(default_factory=list[Table])
    delivered: list[Table] = field(default_factory=list[Table])
    statements: list[str] = field(default_factory=list[str])
    hits: Counter[str] = field(default_factory=Counter[str])

    def target(
        self, definition: ObjectDefinition, metadata: MetaData | None = None
    ) -> Table:
        table = record_table(definition, metadata)
        self.targets.append(table)
        return table

    def edge(self, definition: RelationDefinition) -> Table:
        table = relation_query_table(definition)
        self.edges.append(table)
        return table

    def ranked(  # noqa: PLR0913 - trace the explicit query descriptor owner
        self,
        definition: ObjectDefinition,
        related: RelatedToBatch,
        selection: RecordSelection | None,
        projection: RecordProjection | None = None,
        *,
        target: Table,
        tables: descriptors_module.QueryTables | None = None,
    ) -> Subquery:
        self.delivered.append(target)
        return preview_module.ranked_relation_rows(
            definition, related, selection, projection, target=target, tables=tables
        )

    def before(
        self,
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        context: ExecutionContext,
        _many: object,
    ) -> None:
        assert isinstance(context, DefaultExecutionContext)
        self.statements.append(statement)
        if "preview_row_number" in statement:
            self.hits[str(context.cache_hit)] += 1

    def install(self, patch: pytest.MonkeyPatch) -> None:
        patch.setattr(descriptors_module, "record_table", self.target)
        patch.setattr(descriptors_module, "relation_query_table", self.edge)
        patch.setattr(repository_module, "ranked_relation_rows", self.ranked)


def test_ten_descriptors_keep_same_sql_and_response_with_one_target_table() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        observed: list[tuple[dict[str, Pages], Trace]] = []
        for historical in (True, False):
            trace = Trace()

            async def legacy_table(
                _registry: Registry,
                _session: AsyncSession,
                definition: ObjectDefinition,
                *,
                _trace: Trace = trace,
            ) -> Table:
                # Former helper used exactly this factory for every group.
                return _trace.target(definition)

            async def operation() -> dict[str, Pages]:
                return {key: await case.page(key=key) for key in DESCRIPTORS}

            engine = harness.database.engine
            engine.clear_compiled_cache()
            event.listen(engine.sync_engine, "before_cursor_execute", trace.before)
            started = perf_counter()
            try:
                with pytest.MonkeyPatch.context() as patch:
                    trace.install(patch)
                    if historical:
                        patch.setattr(Registry, "table", legacy_table)
                    pages = await case.uow.execute(operation, read=True)
            finally:
                elapsed = (perf_counter() - started) * 1000
                event.remove(engine.sync_engine, "before_cursor_execute", trace.before)
            observed.append((pages, trace))
            print(  # noqa: T201 - exact isolated same-fixture measurement evidence.
                json.dumps(
                    {
                        "scenario": "10 groups x 6 anchors / one UoW",
                        "mode": "historical_factory"
                        if historical
                        else "registry_owner",
                        "redis": "not configured",
                        "targetTables": len(trace.targets),
                        "edgeTables": len(trace.edges),
                        "nativeMetadata": len(
                            {
                                id(table.metadata)
                                for table in (*trace.targets, *trace.edges)
                            }
                        ),
                        "nativeColumnTypes": sum(
                            len(table.c) for table in (*trace.targets, *trace.edges)
                        ),
                        "sqlCount": len(trace.statements),
                        "cache": dict(trace.hits),
                        "operationWallMs": round(elapsed, 3),
                        "sql": trace.statements,
                    }
                )
            )
        (old_pages, before), (new_pages, after) = observed
        assert old_pages == new_pages
        assert before.statements == after.statements
        groups = len(DESCRIPTORS)
        assert len(before.targets) == groups
        assert len(after.targets) == 1
        assert len(before.edges) == len(after.edges) == groups
        assert all(table is after.targets[0] for table in after.delivered)
        # Each actual edge group is one window query for ALL six anchors.
        assert sum("preview_row_number" in sql for sql in after.statements) == groups
        assert after.hits == before.hits == {"CacheStats.CACHE_MISS": groups}
        assert all(
            len(pages) == ROWS
            and all(page.total == 1 and len(page.items) == 1 for page in pages.values())
            for pages in new_pages.values()
        )

    run_identity_scenario(scenario)


def test_target_lifetime_matches_transaction_and_schema_generation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        trace = Trace()

        async def operation() -> tuple[Table, Table]:
            definition = await case.definition()
            await case.page()
            first = trace.delivered[-1]
            assert first is await case.registry.table(case.uow.session, definition)
            await case.page(key=DESCRIPTORS[-1])
            assert trace.delivered[-1] is first
            case.registry.invalidate(await case.uow.session.connection())
            await case.page()
            second = trace.delivered[-1]
            assert second is not first
            return first, second

        with pytest.MonkeyPatch.context() as patch:
            trace.install(patch)
            first, second = await case.uow.execute(operation)
            third, fourth = await case.uow.execute(operation)
        assert third is not first
        assert third is not second
        assert fourth is not third

    run_identity_scenario(scenario)


def test_cached_target_cannot_bypass_task_or_active_unit_of_work_guards() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> None:
            first = await case.page()
            with pytest.raises(ConcurrentUnitOfWorkError):
                await asyncio.create_task(case.page())
            assert await case.page() == first

        await case.uow.execute(operation)
        with pytest.raises(InactiveUnitOfWorkError):
            await case.page()

    run_identity_scenario(scenario)


class ExpectedRollbackError(RuntimeError):
    """Test-only caller failure after a real transactional schema publication."""


async def publish_extra_target_field(harness: IdentityHarness, case: Case) -> None:
    definition = await case.definition()
    document = json.loads(definition.snapshot)
    fields = cast("dict[str, object]", document["fields"])
    fields["fixtureNote"] = {"type": "short_text"}
    applier = await harness.container.get(SchemaApplier)
    await applier.apply_definitions(
        await case.uow.session.connection(), [parse_definition(document)]
    )


def test_publication_uses_new_target_and_rejects_previous_storage_definition() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        trace = Trace()

        async def operation() -> None:
            previous = await case.definition()
            before = await case.page()
            first = trace.delivered[-1]
            await publish_extra_target_field(harness, case)
            assert await case.page() == before
            second = trace.delivered[-1]
            assert second is not first
            assert "fixtureNote" not in first.c
            assert "fixtureNote" in second.c
            with pytest.raises(DefinitionError, match="applied domain"):
                await case.page(definition=previous)

        with pytest.MonkeyPatch.context() as patch:
            trace.install(patch)
            await case.uow.execute(operation)

    run_identity_scenario(scenario)


def test_rolled_back_publication_does_not_retain_candidate_target() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        trace = Trace()
        candidate: list[ObjectDefinition] = []

        async def operation() -> None:
            await case.page()
            await publish_extra_target_field(harness, case)
            candidate.append(await case.definition())
            await case.page()
            assert "fixtureNote" in trace.delivered[-1].c
            raise ExpectedRollbackError

        async def restored() -> None:
            previous = trace.delivered[-1]
            await case.page()
            assert trace.delivered[-1] is not previous
            assert "fixtureNote" not in trace.delivered[-1].c
            with pytest.raises(DefinitionError, match="applied domain"):
                await case.page(definition=candidate[0])

        with pytest.MonkeyPatch.context() as patch:
            trace.install(patch)
            with pytest.raises(ExpectedRollbackError):
                await case.uow.execute(operation)
            await case.uow.execute(restored)

    run_identity_scenario(scenario)


def test_nested_failure_rejects_cached_target_and_next_operation_rebuilds_it() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        trace = Trace()

        async def fail() -> None:
            raise ExpectedRollbackError

        async def operation() -> None:
            await case.page()
            with pytest.raises(ExpectedRollbackError):
                await case.uow.execute(fail)
            with pytest.raises(InactiveUnitOfWorkError):
                await case.page()

        with pytest.MonkeyPatch.context() as patch:
            trace.install(patch)
            with pytest.raises(NestedOperationFailedError):
                await case.uow.execute(operation)
            before = trace.delivered[-1]
            await case.uow.execute(case.page)
            assert trace.delivered[-1] is not before

    run_identity_scenario(scenario)


def test_target_descriptor_does_not_cache_record_values() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        trace = Trace()

        async def operation() -> None:
            pages = await case.page()
            first = trace.delivered[-1]
            item = next(iter(pages.values())).items[0]
            await case.uow.session.execute(
                update(first).where(first.c.record_id == item.id).values(name="Changed")
            )
            changed = await case.page()
            assert trace.delivered[-1] is first
            assert all(
                page.items[0].values["name"] == "Changed" for page in changed.values()
            )

        with pytest.MonkeyPatch.context() as patch:
            trace.install(patch)
            await case.uow.execute(operation)

    run_identity_scenario(scenario)
