"""Exact bounded target plans and native writes without derived dependents."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime
from decimal import Decimal
from time import perf_counter, process_time
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import select, text

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.calculations.operation_locks import TARGETS_KEY
from mp_crm.orm.execution.tables import audit
from mp_crm.orm.relations.tables import relation_table
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.operation_scope import record_operation, record_target
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import Callable

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
FRESH_NATIVE = "Fresh native"


def local_response_documents() -> list[dict[str, object]]:
    documents = relation_documents()
    project = cast("dict[str, object]", documents[0]["fields"])
    for key in ("paidTotal", "names", "count"):
        del project[key]
    project["description"] = {"type": "short_text"}
    del cast("dict[str, object]", documents[1]["fields"])["projectName"]
    return documents


@pytest.mark.parametrize("children", [999, 1000])
def test_record_component_has_exact_thousand_record_bound(
    children: int,
    record_property: Callable[[str, object], None],
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        await apply_test_definitions(harness, local_response_documents())
        writer = await harness.container.get(RecordWriter)
        project = await writer.create("CalcProject", {"name": "Root"})
        registry = await harness.container.get(Registry)
        now = datetime.now(UTC)
        ids = [uuid4() for _ in range(children)]
        async with harness.database.engine.begin() as connection:
            catalogue = await registry.catalogue(connection)
            definition = catalogue.objects["CalcItem"]
            await connection.execute(
                identity_table.insert(),
                [
                    {
                        "id": item,
                        "object_id": definition.id,
                        "version": 1,
                        "created_at": now,
                        "updated_at": now,
                    }
                    for item in ids
                ],
            )
            await connection.execute(
                record_table(definition).insert(),
                [{"record_id": item, "name": "Fixture", "amount": 1} for item in ids],
            )
            relation = catalogue.relations.get("CalcItem", "project")
            await connection.execute(
                relation_table(relation).insert(),
                [{"source_id": item, "target_id": project.id} for item in ids],
            )
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        uow = await harness.container.get(IUnitOfWork)

        async def inspect_plan() -> None:
            targets = cast(
                "frozenset[RecordReference] | None", raw.session.info.get(TARGETS_KEY)
            )
            if children == 999:  # noqa: PLR2004 - exact bound includes the parent.
                assert isinstance(targets, frozenset)
                assert len(targets) == children + 1
            else:
                assert targets is None

        started, cpu_started = perf_counter(), process_time()
        with (
            record_operation(frozenset({"CalcProject"})),
            record_target(RecordReference("CalcProject", project.id)),
        ):
            await uow.execute(inspect_plan, read=True)
        record_property("target_plan_wall_ms", (perf_counter() - started) * 1000)
        record_property(
            "target_plan_process_cpu_ms", (process_time() - cpu_started) * 1000
        )

    run_identity_scenario(scenario)


def test_irrelevant_patch_skips_locks_and_preserves_derived_before() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, local_response_documents())
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        uow = await harness.container.get(IUnitOfWork)
        project = await writer.create(
            "CalcProject", {"name": "Root"}, actor_id=admin.id
        )
        item = await writer.create("CalcItem", {"name": "Item", "amount": "1"})
        item = await set_test_project(harness, admin.id, item, project)
        project = await reader.get("CalcProject", project.id)
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold_native() -> None:
            async def operation() -> None:
                held = await raw.session.scalar(
                    text(
                        "SELECT count(*) FROM pg_locks "
                        "WHERE locktype = 'advisory' AND pid = pg_backend_pid()"
                    )
                )
                # Only maintenance, IAM and schema freshness fences, even though
                # this object participates in a cross-record rollup component.
                assert held == 3  # noqa: PLR2004 - the three existing freshness gates.
                await writer.update(
                    "CalcProject",
                    project.id,
                    project.version,
                    {"description": FRESH_NATIVE},
                    actor_id=admin.id,
                )
                entered.set()
                await release.wait()

            with (
                record_operation(frozenset({"CalcProject"})),
                record_target(
                    RecordReference("CalcProject", project.id),
                    fields=frozenset({"description"}),
                ),
            ):
                await uow.execute(operation)

        held = asyncio.create_task(hold_native())
        derived: asyncio.Task[RecordResult] | None = None
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            derived = asyncio.create_task(
                writer.update("CalcItem", item.id, item.version, {"amount": "2"})
            )
            done, _ = await asyncio.wait((derived,), timeout=0.1)
            assert not done
        finally:
            release.set()
            try:
                await held
            finally:
                if derived is not None:
                    await derived
        current = await reader.get("CalcProject", project.id)
        assert current.values["description"] == FRESH_NATIVE
        assert current.values["total"] == Decimal(2)
        assert current.version == project.version + 2
        async with harness.database.engine.connect() as connection:
            details = await connection.scalar(
                select(audit.c.details_json)
                .where(audit.c.record_id == project.id)
                .order_by(audit.c.sequence.desc())
                .limit(1)
            )
        assert isinstance(details, str)
        change = json.loads(details)
        assert change["before"]["version"] == project.version + 1
        assert {"description": FRESH_NATIVE, "total": "1.00"}.items() <= change[
            "before"
        ]["values"].items()
        assert change["after"]["version"] == current.version
        assert [
            (change[side]["createdBy"], change[side]["updatedBy"])
            for side in ("before", "after")
        ] == [(str(admin.id), str(admin.id))] * 2

    run_identity_scenario(scenario)
