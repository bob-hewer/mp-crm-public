"""Real PostgreSQL dependency target, publication and cancellation acceptance."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from decimal import Decimal
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import func, select, text

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.calculations.operation_locks import TARGETS_KEY
from mp_crm.orm.execution.tables import audit
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.operation_scope import record_operation, record_target
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@dataclass(frozen=True)
class _Case:
    admin: UUID
    writer: RecordWriter
    reader: RecordReader
    uow: IUnitOfWork
    projects: tuple[RecordResult, ...]
    items: tuple[RecordResult, ...]


async def target_lock_case(harness: IdentityHarness) -> _Case:
    admin = await harness.bootstrap()
    await apply_test_definitions(harness, relation_documents())
    writer = await harness.container.get(RecordWriter)
    reader = await harness.container.get(RecordReader)
    projects = tuple(
        [
            await writer.create("CalcProject", {"name": name})
            for name in ("First", "Second")
        ]
    )
    items: list[RecordResult] = []
    for project in projects:
        item = await writer.create("CalcItem", {"name": "Item", "amount": "1"})
        await set_test_project(harness, admin.id, item, project)
        items.append(await reader.get("CalcItem", item.id))
    return _Case(
        admin.id,
        writer,
        reader,
        await harness.container.get(IUnitOfWork),
        projects,
        tuple(items),
    )


async def wait_for_advisory(harness: IdentityHarness) -> None:
    async with asyncio.timeout(2):
        while True:
            async with harness.database.engine.connect() as connection:
                waiting = await connection.scalar(
                    text(
                        "SELECT count(*) FROM pg_locks "
                        "WHERE locktype = 'advisory' AND NOT granted "
                        "AND database = (SELECT oid FROM pg_database "
                        "WHERE datname = current_database())"
                    )
                )
            if waiting:
                return
            await asyncio.sleep(0.01)


def test_precise_read_keeps_overlapping_stored_and_virtual_values_atomic() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await target_lock_case(harness)
        entered, release = asyncio.Event(), asyncio.Event()
        first = case.projects[0]

        async def held_read() -> None:
            async def operation() -> None:
                before = await case.reader.get("CalcProject", first.id)
                entered.set()
                await release.wait()
                after = await case.reader.get("CalcProject", first.id)
                assert after.values == before.values
                assert after.values["total"] == Decimal(1)
                assert after.values["paidTotal"] == Decimal(0)

            with (
                record_operation(frozenset({"CalcProject"})),
                record_target(RecordReference("CalcProject", first.id)),
            ):
                await case.uow.execute(operation, read=True)

        held = asyncio.create_task(held_read())
        mutation: asyncio.Task[RecordResult] | None = None
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            item = case.items[0]
            mutation = asyncio.create_task(
                case.writer.update("CalcItem", item.id, item.version, {"amount": "10"})
            )
            await wait_for_advisory(harness)
            assert not mutation.done()
            independent = case.items[1]
            await asyncio.wait_for(
                case.writer.update(
                    "CalcItem", independent.id, independent.version, {"amount": "20"}
                ),
                timeout=2,
            )
        finally:
            release.set()
            try:
                await held
            finally:
                if mutation is not None:
                    await mutation
        assert (await case.reader.get("CalcProject", first.id)).values[
            "total"
        ] == Decimal(10)

    run_identity_scenario(scenario)


def test_relation_reassignment_preserves_both_totals_after_scalar_commit() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await target_lock_case(harness)
        item = case.items[0]
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold() -> None:
            async def operation() -> None:
                await case.writer.update(
                    "CalcItem", item.id, item.version, {"amount": "10"}
                )
                entered.set()
                await release.wait()

            with (
                record_operation(frozenset({"CalcItem"})),
                record_target(
                    RecordReference("CalcItem", item.id), fields=frozenset({"amount"})
                ),
            ):
                await case.uow.execute(operation)

        held = asyncio.create_task(hold())
        reassignment: asyncio.Task[RecordResult] | None = None
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            reassignment = asyncio.create_task(
                set_test_project(harness, case.admin, item, case.projects[1])
            )
            await wait_for_advisory(harness)
            assert not reassignment.done()
        finally:
            release.set()
            await held
            if reassignment is not None:
                await reassignment
        values = [
            (await case.reader.get("CalcProject", project.id)).values["total"]
            for project in case.projects
        ]
        assert values == [Decimal(0), Decimal(11)]

    run_identity_scenario(scenario)


def test_cancelled_precise_mutation_rolls_back_values_versions_and_audit() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await target_lock_case(harness)
        item = case.items[0]
        before = await case.reader.get("CalcProject", case.projects[0].id)
        entered, release = asyncio.Event(), asyncio.Event()
        async with harness.database.engine.connect() as connection:
            original_audit = await connection.scalar(
                select(func.count()).select_from(audit)
            )

        async def hold() -> None:
            async def operation() -> None:
                await case.writer.update(
                    "CalcItem", item.id, item.version, {"amount": "10"}
                )
                entered.set()
                await release.wait()

            with (
                record_operation(frozenset({"CalcItem"})),
                record_target(
                    RecordReference("CalcItem", item.id), fields=frozenset({"amount"})
                ),
            ):
                await case.uow.execute(operation)

        task = asyncio.create_task(hold())
        await asyncio.wait_for(entered.wait(), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert (await case.reader.get("CalcItem", item.id)).version == item.version
        after = await case.reader.get("CalcProject", before.id)
        assert after.version == before.version
        assert after.values == before.values
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(select(func.count()).select_from(audit))
                == original_audit
            )
        updated = await case.writer.update(
            "CalcItem", item.id, item.version, {"amount": "20"}
        )
        assert updated.version == item.version + 1
        assert (await case.reader.get("CalcProject", before.id)).values[
            "total"
        ] == Decimal(20)

    run_identity_scenario(scenario)


def test_publication_waits_for_precise_operation_then_exposes_new_definition() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await target_lock_case(harness)
        item = case.items[0]
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold() -> None:
            async def operation() -> None:
                await case.writer.update(
                    "CalcItem", item.id, item.version, {"amount": "10"}
                )
                entered.set()
                await release.wait()

            with (
                record_operation(frozenset({"CalcItem"})),
                record_target(
                    RecordReference("CalcItem", item.id), fields=frozenset({"amount"})
                ),
            ):
                await case.uow.execute(operation)

        held = asyncio.create_task(hold())
        publication: asyncio.Task[None] | None = None
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            documents = relation_documents()
            fields = cast("dict[str, object]", documents[0]["fields"])
            fields["published"] = {"type": "short_text", "defaultValue": "Fresh"}
            publication = asyncio.create_task(
                apply_test_definitions(harness, documents)
            )
            await wait_for_advisory(harness)
            assert not publication.done()
        finally:
            release.set()
            await held
            if publication is not None:
                await publication
        row = await case.reader.get("CalcProject", case.projects[0].id)
        assert row.values["published"] == "Fresh"
        assert row.values["total"] == Decimal(10)

    run_identity_scenario(scenario)


def test_precise_scope_rejects_nested_write_outside_discovered_record_component() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        case = await target_lock_case(harness)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        first, second = case.items

        async def operation() -> None:
            assert raw.session.info[TARGETS_KEY] == frozenset(
                {
                    RecordReference("CalcItem", first.id),
                    RecordReference("CalcProject", case.projects[0].id),
                }
            )
            await case.writer.update(
                "CalcItem", first.id, first.version, {"amount": "10"}
            )
            await case.writer.update(
                "CalcItem", second.id, second.version, {"amount": "20"}
            )

        with (
            record_operation(frozenset({"CalcItem"})),
            record_target(
                RecordReference("CalcItem", first.id), fields=frozenset({"amount"})
            ),
            pytest.raises(RuntimeError, match="declared calculation targets"),
        ):
            await case.uow.execute(operation)
        assert (await case.reader.get("CalcItem", first.id)).version == first.version
        assert (await case.reader.get("CalcItem", second.id)).version == second.version

    run_identity_scenario(scenario)
