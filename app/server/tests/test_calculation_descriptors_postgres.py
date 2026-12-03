"""Calculation native descriptors reuse the applied owner without changing SQL."""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections import Counter
from dataclasses import dataclass, field
from decimal import Decimal
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import event, inspect
from sqlalchemy.dialects.postgresql import dialect
from sqlalchemy.schema import CreateTable

from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.calculations.interpreter import Budget
from mp_crm.core.contracts import (
    ConcurrentUnitOfWorkError,
    InactiveUnitOfWorkError,
    NestedOperationFailedError,
)
from mp_crm.core.execution.changes import ChangeBuffer
from mp_crm.core.execution.context import ensure_context
from mp_crm.orm import query_tables as descriptors_module
from mp_crm.orm.calculations import data_source as source_module
from mp_crm.orm.calculations import materializer as materializer_module
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.calculations.materializer import MaterializationPlan, materialize
from mp_crm.orm.execution.observer import BUFFER_KEY
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.selection import RecordSelection
from mp_crm.relations.models import RecordReference
from tests.test_calculation_read_path_postgres import seed_project
from tests.test_identity_postgres import run_identity_scenario
from tests.test_materializer_prefetch_postgres import (
    NOW,
    ROOTS,
    UPDATED_VERSION,
    FixedClock,
    Trace,
    clear_results,
    fixture,
)
from tests.test_registry_table_postgres import (
    ExpectedRollbackError,
    TableCase,
    document,
    prepare,
    publish_extra,
)
from tests.test_schema_removal_notification_postgres import object_removal

if TYPE_CHECKING:
    from sqlalchemy import Table
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.core.execution.changes import Change
    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@dataclass
class DescriptorTrace(Trace):
    bindings: list[str] = field(default_factory=list[str])

    def before(
        self,
        connection: Connection,
        _cursor: object,
        statement: str,
        parameters: object,
        _context: ExecutionContext,
        _many: object,
    ) -> None:
        super().before(connection, _cursor, statement, parameters, _context, _many)
        self.bindings.append(repr(parameters))


@dataclass(frozen=True)
class Outcome:
    rows: tuple[RecordResult, ...]
    remaining: int
    changes: tuple[Change, ...]
    trace: DescriptorTrace


async def compare(
    harness: IdentityHarness, references: tuple[RecordReference, ...]
) -> tuple[Outcome, Outcome]:
    registry = await harness.container.get(Registry)
    uow = await harness.container.get(SqlAlchemyUnitOfWork)

    async def operation() -> tuple[Outcome, Outcome]:
        session = uow.session
        catalogue = await registry.catalogue(session)
        connection = await session.connection()
        await clear_results(connection, catalogue)
        outcomes: list[Outcome] = []
        with ensure_context():
            for owner in (None, registry):
                source = CalculationDataSource(session, catalogue, registry=owner)
                trace, budget, changes = DescriptorTrace(), Budget(), ChangeBuffer()
                savepoint = await connection.begin_nested()
                try:
                    event.listen(
                        connection.sync_connection,
                        "before_cursor_execute",
                        trace.before,
                    )
                    try:
                        with pytest.MonkeyPatch.context() as patch:
                            patch.setattr(source_module, "record_table", trace.table)
                            patch.setattr(
                                descriptors_module, "record_table", trace.table
                            )
                            patch.setattr(materializer_module, "datetime", FixedClock)
                            patch.setitem(session.info, BUFFER_KEY, changes)
                            await materialize(
                                source,
                                catalogue,
                                MaterializationPlan(references=frozenset(references)),
                                budget=budget,
                            )
                    finally:
                        event.remove(
                            connection.sync_connection,
                            "before_cursor_execute",
                            trace.before,
                        )
                    found = await source.records_by_reference(references)
                    outcomes.append(
                        Outcome(
                            tuple(
                                row
                                for reference in references
                                if (row := found[reference]) is not None
                            ),
                            budget.remaining,
                            changes.entries(),
                            trace,
                        )
                    )
                finally:
                    await savepoint.rollback()
        before, after = outcomes
        return before, after

    return await uow.execute(operation)


@pytest.mark.parametrize("objects", [1, 2])
def test_native_reuse_preserves_sql_bindings_results_budget_versions_and_journal(
    objects: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        references = await fixture(harness, objects=objects)
        before, after = await compare(harness, references)
        assert after.rows == before.rows
        assert after.remaining == before.remaining
        assert after.changes == before.changes
        assert len(after.changes) == ROOTS
        assert all(change.event_type == "record.calculate" for change in after.changes)
        assert all(row.values["total"] == Decimal("6.50") for row in after.rows)
        assert all(
            row.version == UPDATED_VERSION and row.updated_at == NOW
            for row in after.rows
        )
        assert after.trace.statements == before.trace.statements
        assert after.trace.bindings == before.trace.bindings
        # Identity lock, grouped read/typed UPDATE per object, identity UPDATE.
        assert "FOR UPDATE" in after.trace.statements[0]
        assert len(after.trace.statements) == objects * 2 + 2
        assert len(after.trace.writes) == len(before.trace.writes) == objects + 1
        assert len(before.trace.tables) == objects * 2
        assert len(after.trace.tables) == objects
        assert len({id(table.metadata) for table in after.trace.tables}) == objects
        print(  # noqa: T201 - coordinator evidence; excludes setup/catalogue and verification SQL.
            json.dumps(
                {
                    "scenario": f"post-A materialization / {objects} object groups",
                    "redis": "not configured",
                    "freshTables": len(before.trace.tables),
                    "registryTables": len(after.trace.tables),
                    "sqlEach": len(after.trace.statements),
                    "writesEach": len(after.trace.writes),
                    "sqlBindingsEqual": True,
                    "rowsBudgetVersionsJournalEqual": True,
                    "signatures": {
                        hashlib.sha256(sql.encode()).hexdigest(): count
                        for sql, count in Counter(after.trace.statements).items()
                    },
                }
            )
        )

    run_identity_scenario(scenario)


async def source_for(case: TableCase) -> CalculationDataSource:
    return CalculationDataSource(
        case.repository.session,
        await case.registry.catalogue(case.repository.session),
        registry=case.registry,
    )


def test_source_reuses_applied_table_only_in_current_transaction() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> Table:
            source = await source_for(case)
            definition = source.catalogue.objects["TableFixture"]
            table = await source.table(definition)
            assert await source.table(definition) is table
            assert (
                await case.registry.table(case.repository.session, definition) is table
            )
            other = source.catalogue.objects["User"]
            assert (await source.table(other)).metadata is not table.metadata
            return table

        first = await case.uow.execute(operation)
        assert await case.uow.execute(operation) is not first
        async with harness.database.session_factory() as session:
            async with session.begin():
                catalogue = await case.registry.catalogue(session)
                source = CalculationDataSource(
                    session, catalogue, registry=case.registry
                )
                first = await source.table(catalogue.objects["TableFixture"])
            async with session.begin():
                catalogue = await case.registry.catalogue(session)
                source = CalculationDataSource(
                    session, catalogue, registry=case.registry
                )
                assert (
                    await source.table(catalogue.objects["TableFixture"]) is not first
                )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("rollback", [False, True])
def test_source_schema_generation_and_rollback_preserve_ddl_lifecycle(
    *, rollback: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        originals: list[Table] = []

        async def operation() -> None:
            source = await source_for(case)
            definition = source.catalogue.objects["TableFixture"]
            original = await source.table(definition)
            originals.append(original)
            await publish_extra(harness, case)
            changed = await source_for(case)
            current = changed.catalogue.objects["TableFixture"]
            replacement = await changed.table(current)
            assert current.id == definition.id
            assert current.field("name").id == definition.field("name").id
            assert replacement is not original
            assert "extra" not in original.c
            assert "extra" in replacement.c
            with pytest.raises(DefinitionError, match="applied domain"):
                await source.table(definition)
            connection = await case.repository.session.connection()
            candidate = CalculationDataSource(connection, changed.catalogue)
            fresh = await candidate.table(current)
            assert fresh is not replacement
            assert await candidate.table(current) is not fresh
            assert str(CreateTable(fresh).compile(dialect=dialect())) == str(
                CreateTable(replacement).compile(dialect=dialect())
            )
            if rollback:
                raise ExpectedRollbackError

        if rollback:
            with pytest.raises(ExpectedRollbackError):
                await case.uow.execute(operation)
        else:
            await case.uow.execute(operation)

        async def recovered() -> Table:
            source = await source_for(case)
            return await source.table(source.catalogue.objects["TableFixture"])

        table = await case.uow.execute(recovered)
        assert table is not originals[0]
        assert ("extra" in table.c) is not rollback
        async with harness.database.engine.connect() as connection:
            columns = await connection.run_sync(
                lambda sync: inspect(sync).get_columns(table.name)
            )
        assert ("extra" in {column["name"] for column in columns}) is not rollback

    run_identity_scenario(scenario)


def test_same_source_recreated_object_uses_new_applied_uuid() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        applier = await harness.container.get(SchemaApplier)

        async def operation() -> None:
            source = await source_for(case)
            original = source.catalogue.objects["TableFixture"]
            old_table = await source.table(original)
            connection = await case.repository.session.connection()
            await applier.apply_definitions(
                connection,
                [source.catalogue.objects["User"]],
                publication=PublicationOptions(
                    removals=object_removal(
                        tuple(source.catalogue.objects.values()), original.key
                    )
                ),
            )
            await applier.apply_definitions(connection, [parse_definition(document())])
            changed = await source_for(case)
            replacement = changed.catalogue.objects["TableFixture"]
            assert replacement.id != original.id
            assert replacement.field("name").id != original.field("name").id
            assert await changed.table(replacement) is not old_table
            with pytest.raises(DefinitionError, match="applied domain"):
                await source.table(original)
            assert (
                await changed.record(RecordReference("TableFixture", case.row.id))
                is None
            )

        await case.uow.execute(operation)

    run_identity_scenario(scenario)


def unexpected_fresh_table(*_args: object, **_kwargs: object) -> Table:
    message = "Runtime calculation bypassed its existing applied Registry owner"
    raise AssertionError(message)


def test_runtime_paths_keep_uow_task_guards_and_use_existing_owner() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        project = await seed_project(harness, 1)
        runtime = await harness.container.get(ICalculationRuntime)
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        reference = RecordReference(project.object_key, project.id)

        async def paths() -> None:
            [shown] = await runtime.read((project,))
            assert shown.values["paidTotal"] == Decimal("2.50")
            assert (await runtime.preview(project, ())).values["paidTotal"] == Decimal(
                "2.50"
            )
            assert await runtime.witnesses(project, "paidTotal")
            assert await runtime.visible(reference, RecordSelection())
            await runtime.changed(frozenset({reference}), frozenset())

        with pytest.raises(InactiveUnitOfWorkError):
            await paths()

        async def operation() -> None:
            with pytest.MonkeyPatch.context() as patch:
                patch.setattr(source_module, "record_table", unexpected_fresh_table)
                await paths()
                with pytest.raises(ConcurrentUnitOfWorkError):
                    await asyncio.create_task(paths())
                await paths()

        await uow.execute(operation)
        with pytest.raises(InactiveUnitOfWorkError):
            await paths()

        async def failure() -> None:
            raise ExpectedRollbackError

        async def rollback_only() -> None:
            await paths()
            with pytest.raises(ExpectedRollbackError):
                await uow.execute(failure)
            with pytest.raises(InactiveUnitOfWorkError):
                await paths()

        with pytest.raises(NestedOperationFailedError):
            await uow.execute(rollback_only)
        await uow.execute(paths)

    run_identity_scenario(scenario)


def test_publication_connection_rejects_applied_runtime_owner() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        async with harness.database.engine.connect() as connection:
            catalogue = await case.registry.catalogue(connection)
            with pytest.raises(TypeError, match="require an AsyncSession"):
                CalculationDataSource(connection, catalogue, registry=case.registry)
            source = CalculationDataSource(connection, catalogue)
            definition = catalogue.objects["TableFixture"]
            assert await source.table(definition) is not await source.table(definition)
            assert (
                await source.record(RecordReference(definition.key, case.row.id))
            ) == (case.row)

    run_identity_scenario(scenario)
