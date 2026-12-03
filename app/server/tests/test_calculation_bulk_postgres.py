"""Grouped SQL writes preserve row versions/audit and roll back as one unit."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from decimal import Decimal
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import event, func, select, text
from sqlalchemy.exc import IntegrityError

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.calculations.materializer import MaterializationPlan, materialize
from mp_crm.orm.execution.tables import audit
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry
from mp_crm.records.serialization import record_payload
from mp_crm.records.storage import identity_table, record_table
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import scalar_document
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
GROUPED_UPDATES = 2


async def assert_audit_snapshots(
    connection: AsyncConnection,
    before: dict[RecordReference, RecordResult | None],
    after: dict[RecordReference, RecordResult | None],
    *,
    reject: bool,
) -> None:
    history = (
        await connection.execute(
            select(audit.c.record_id, audit.c.details_json)
            .where(audit.c.object_key == "CalcScalar")
            .order_by(audit.c.sequence)
        )
    ).all()
    expected = [] if reject else sorted(reference.record_id for reference in before)
    assert [row.record_id for row in history] == expected
    for record_id, details in history:
        reference = RecordReference("CalcScalar", record_id)
        previous, current = before[reference], after[reference]
        assert previous is not None
        assert current is not None
        change = json.loads(details)
        assert change["before"] == record_payload(previous)
        assert change["after"] == record_payload(current)
        assert change["changedFields"] == ["total", "updatedAt"]
        assert change["calculated"] is True


@pytest.mark.parametrize(
    ("count", "reject"), [(10, False), (100, False), (1000, False), (10, True)]
)
def test_grouped_materialization_versions_audit_and_rollback(
    count: int, *, reject: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(
            harness,
            [scalar_document({"enabled": True, "expression": "quantity * price"})],
        )
        registry = await harness.container.get(Registry)
        ids = [uuid4() for _ in range(count)]
        now = datetime.now(UTC)
        async with harness.database.engine.begin() as connection:
            definition = await registry.get(connection, "CalcScalar")
            table = record_table(definition)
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
                table.insert(),
                [
                    {
                        "record_id": item,
                        "name": "Fixture",
                        "quantity": 2,
                        "price": Decimal(3),
                        "total": Decimal(0),
                    }
                    for item in ids
                ],
            )
            if reject:
                # Generated physical table name and fixture UUID, never user input.
                await connection.execute(
                    text(
                        f'ALTER TABLE "{table.name}" ADD CONSTRAINT reject_fixture '
                        f"CHECK (record_id != '{ids[0]}'::uuid OR total = 0)"
                    )
                )
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        uow = await harness.container.get(IUnitOfWork)
        updates: list[str] = []

        def executed(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event callback signature.
        ) -> None:
            if statement.startswith("UPDATE ") and (
                table.name in statement or identity_table.name in statement
            ):
                updates.append(statement)

        async def rebuild() -> None:
            catalogue = await registry.catalogue(raw.session)
            await materialize(
                CalculationDataSource(raw.session, catalogue, registry=registry),
                catalogue,
                MaterializationPlan(
                    references=frozenset(
                        RecordReference("CalcScalar", item) for item in ids
                    )
                ),
            )

        async def snapshots() -> dict[RecordReference, RecordResult | None]:
            catalogue = await registry.catalogue(raw.session)
            return await CalculationDataSource(
                raw.session, catalogue, registry=registry
            ).records_by_reference(
                tuple(RecordReference("CalcScalar", item) for item in ids)
            )

        before = await uow.execute(snapshots, read=True)

        event.listen(
            harness.database.engine.sync_engine, "before_cursor_execute", executed
        )
        try:
            with actor_context(admin.id):
                if reject:
                    with pytest.raises(IntegrityError):
                        await uow.execute(rebuild)
                else:
                    await uow.execute(rebuild)
                    assert len(updates) == GROUPED_UPDATES
                    updates.clear()
                    await uow.execute(rebuild)
                    assert updates == []
        finally:
            event.remove(
                harness.database.engine.sync_engine, "before_cursor_execute", executed
            )
        after = await uow.execute(snapshots, read=True)
        async with harness.database.engine.connect() as connection:
            stored = (
                await connection.execute(
                    select(table.c.total, identity_table.c.version).join(
                        identity_table, identity_table.c.id == table.c.record_id
                    )
                )
            ).all()
            assert len(stored) == count
            assert all(
                total == (0 if reject else 6) and version == (1 if reject else 2)
                for total, version in stored
            )
            recorded = await connection.scalar(
                select(func.count())
                .select_from(audit)
                .where(audit.c.object_key == "CalcScalar")
            )
            assert recorded == (0 if reject else count)
            await assert_audit_snapshots(connection, before, after, reject=reject)

    run_identity_scenario(scenario)
