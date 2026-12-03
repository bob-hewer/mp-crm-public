"""Comparable read workload on disposable PostgreSQL; reports counts and timing."""

from __future__ import annotations

import asyncio
import json
from decimal import Decimal
from http import HTTPStatus
from statistics import median
from time import perf_counter
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import event
from sqlalchemy.engine import Engine

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.calculations.runtime import CalculationRuntime
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.writer import RecordWriter
from tests.presentation_support import ENTITY, create, grant, setup
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_metadata import scalar_document
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    import httpx
    from sqlalchemy.engine import Connection, ExecutionContext

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
RECORD_COUNT = 12


def test_read_workload_measurements() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        for index in range(RECORD_COUNT):
            await create(harness, case.admin_id, f"Item {index:02}", amount="2.00")
        statements: list[str] = []

        def observe(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            statements.append(statement)

        async def read() -> None:
            response = await client.post(
                f"/api/views/{ENTITY}/table/query",
                headers=case.admin_headers,
                json={"limit": 50},
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert len(response.json()["items"]) == RECORD_COUNT

        await read()
        event.listen(Engine, "before_cursor_execute", observe)
        try:
            times: list[float] = []
            for _ in range(5):
                start = perf_counter()
                await read()
                times.append((perf_counter() - start) * 1000)
            sql_per_read = len(statements) / 5
            registry_per_read = (
                sum("FROM mp_registry_" in sql for sql in statements) / 5
            )
            start = perf_counter()
            await asyncio.gather(*(read() for _ in range(8)))
            parallel_ms = (perf_counter() - start) * 1000
            print(  # noqa: T201 - benchmark report
                json.dumps(
                    {
                        "records": 12,
                        "median_ms": round(median(times), 1),
                        "sql_per_read": sql_per_read,
                        "registry_selects": registry_per_read,
                        "eight_concurrent_ms": round(parallel_ms, 1),
                    }
                )
            )
        finally:
            event.remove(Engine, "before_cursor_execute", observe)

    run_http_scenario(scenario)


def test_reads_overlap_and_account_revocation_waits_for_current_read() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case)
        uow = await harness.container.get(IUnitOfWork)
        authorization = await harness.container.get(RecordAuthorization)
        accounts = await harness.container.get(IAccountRepository)
        administration = await harness.container.get(UserAdministration)
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold() -> None:
            decision = await authorization.resolve(case.member_id, ENTITY)
            decision.require("read")
            entered.set()
            await release.wait()
            (await authorization.resolve(case.member_id, ENTITY)).require("read")

        first = asyncio.create_task(uow.execute(hold, read=True))
        blocked = None
        try:
            await asyncio.wait_for(entered.wait(), 2)
            # HTTP session + IAM + record authorization must all permit this read
            # while another full read transaction is still holding its fences.
            response = await asyncio.wait_for(
                client.post(
                    f"/api/views/{ENTITY}/table/query",
                    json={},
                    headers=case.member_headers,
                ),
                2,
            )
            assert response.status_code == HTTPStatus.OK, response.text

            async def account_version() -> int:
                account = await accounts.get(case.member_id)
                assert account is not None
                return account.version

            version = await uow.execute(account_version, read=True)
            blocked = asyncio.create_task(
                administration.set_blocked(
                    case.admin_id, case.member_id, version, blocked=True
                )
            )
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(asyncio.shield(blocked), 0.1)
        finally:
            release.set()
            await first
            if blocked is not None:
                await blocked
        response = await client.post(
            f"/api/views/{ENTITY}/table/query", json={}, headers=case.member_headers
        )
        assert response.status_code == HTTPStatus.UNAUTHORIZED

    run_http_scenario(scenario)


def test_calculations_read_consistently_and_cannot_upgrade_to_write() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        document = scalar_document({"enabled": True, "expression": "quantity * price"})
        fields = cast("dict[str, object]", document["fields"])
        fields["virtualTotal"] = {
            "type": "decimal",
            "storage": "virtual",
            "formula": {"enabled": True, "expression": "total + 1"},
        }
        await apply_test_definitions(harness, [document])
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        uow = await harness.container.get(IUnitOfWork)
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 3, "price": "2.50"}
        )
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold() -> None:
            before = await reader.get("CalcScalar", row.id)
            entered.set()
            await release.wait()
            assert (await reader.get("CalcScalar", row.id)).values == before.values

        first = asyncio.create_task(uow.execute(hold, read=True))
        update = None
        try:
            await asyncio.wait_for(entered.wait(), 2)
            current = await asyncio.wait_for(reader.get("CalcScalar", row.id), 2)
            assert current.values["virtualTotal"] == Decimal("8.50")
            update = asyncio.create_task(
                writer.update("CalcScalar", row.id, row.version, {"quantity": 4})
            )
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(asyncio.shield(update), 0.1)
        finally:
            release.set()
            await first
            if update is not None:
                await update
        current = await reader.get("CalcScalar", row.id)
        assert current.values["total"] == Decimal("10.00")
        assert current.values["virtualTotal"] == Decimal("11.00")
        with pytest.raises(RuntimeError, match="cannot upgrade"):
            await uow.execute(
                lambda: writer.update(
                    "CalcScalar", row.id, current.version, {"quantity": 5}
                ),
                read=True,
            )
        assert (await reader.get("CalcScalar", row.id)).version == current.version

    run_identity_scenario(scenario)


def test_registry_snapshot_lives_only_in_its_transaction_and_publication_waits() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        document = scalar_document()
        await apply_test_definitions(harness, [document])
        registry = await harness.container.get(Registry)
        uow = await harness.container.get(IUnitOfWork)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold() -> None:
            first = await registry.catalogue(raw.session)
            assert (await registry.catalogue(raw.session)) is first
            assert (await CalculationRuntime(raw, registry).catalogue()) is first
            entered.set()
            await release.wait()
            assert (await registry.catalogue(raw.session)) is first

        first = asyncio.create_task(uow.execute(hold, read=True))
        publication = None
        try:
            await asyncio.wait_for(entered.wait(), 2)
            fields = cast("dict[str, object]", document["fields"])
            fields["extra"] = {"type": "short_text"}
            publication = asyncio.create_task(
                apply_test_definitions(harness, [document])
            )
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(asyncio.shield(publication), 0.1)
        finally:
            release.set()
            await first
            if publication is not None:
                await publication
        # Reuse the same AsyncSession across two transactions: no pooled/session
        # cache is allowed to leak into a later transaction, including rollback.
        async with harness.database.session_factory() as session:
            async with session.begin():
                old = await registry.catalogue(session)
                assert old.objects["CalcScalar"].field("extra").key == "extra"
                first_tables = registry.query_tables(session)
            async with session.begin():
                rolled_back = await registry.catalogue(session)
                rollback_tables = registry.query_tables(session)
                assert rollback_tables is not first_tables
                await session.rollback()
            fields["afterRollback"] = {"type": "short_text"}
            await apply_test_definitions(harness, [document])
            async with session.begin():
                current = await registry.catalogue(session)
                assert current is not rolled_back
                assert (
                    current.objects["CalcScalar"].field("afterRollback").key
                    == "afterRollback"
                )
                assert registry.query_tables(session) is not rollback_tables

    run_identity_scenario(scenario)
