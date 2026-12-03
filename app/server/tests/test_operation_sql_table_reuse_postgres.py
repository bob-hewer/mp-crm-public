"""Private auth/ACL SQL structures retain the current applied operation owner."""

from __future__ import annotations

import asyncio
from collections import Counter
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Literal
from uuid import uuid4

import pytest
from sqlalchemy import event
from sqlalchemy.engine.default import DefaultExecutionContext

from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.auth.models import StoredSession
from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.contracts import (
    ConcurrentUnitOfWorkError,
    InactiveUnitOfWorkError,
    NestedOperationFailedError,
)
from mp_crm.orm.access.repository import AccessRepository
from mp_crm.orm.access.tables import AccessTables
from mp_crm.orm.auth.session_repository import SessionRepository
from mp_crm.orm.auth.tables import AuthenticationTables
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
type Owner = Literal["auth", "acl"]
type NativeTables = AuthenticationTables | AccessTables
REPEATS = 5


class SessionProbe(SessionRepository):
    async def structures(self) -> AuthenticationTables:
        return await self._tables()


class AccessProbe(AccessRepository):
    async def structures(self) -> AccessTables:
        return await self._tables()


@dataclass(frozen=True)
class Case:
    uow: SqlAlchemyUnitOfWork
    registry: Registry
    sessions: SessionProbe
    access: AccessProbe
    administrator: RecordResult

    async def tables(self, owner: Owner) -> NativeTables:
        if owner == "auth":
            return await self.sessions.structures()
        return await self.access.structures()


async def prepare(harness: IdentityHarness) -> Case:
    administrator = await harness.bootstrap()
    uow = await harness.container.get(SqlAlchemyUnitOfWork)
    registry = await harness.container.get(Registry)
    return Case(
        uow,
        registry,
        SessionProbe(uow, registry, await harness.container.get(AuthenticationPolicy)),
        AccessProbe(uow, registry),
        administrator,
    )


@pytest.mark.parametrize("owner", ["auth", "acl"])
def test_native_descriptors_reuse_only_current_transaction_and_generation(
    owner: Owner,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> tuple[NativeTables, NativeTables]:
            first = await case.tables(owner)
            assert await case.tables(owner) is first
            case.registry.invalidate(await case.uow.session.connection())
            second = await case.tables(owner)
            assert second is not first
            assert await case.tables(owner) is second
            return first, second

        first, second = await case.uow.execute(operation)
        next_first, next_second = await case.uow.execute(operation)
        assert next_first is not first
        assert next_first is not second
        assert next_second is not next_first

    run_identity_scenario(scenario)


@pytest.mark.parametrize("owner", ["auth", "acl"])
def test_cached_native_descriptors_keep_task_and_transaction_guards(
    owner: Owner,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> None:
            first = await case.tables(owner)
            with pytest.raises(ConcurrentUnitOfWorkError):
                await asyncio.create_task(case.tables(owner))
            assert await case.tables(owner) is first

        await case.uow.execute(operation)
        with pytest.raises(InactiveUnitOfWorkError):
            await case.tables(owner)

    run_identity_scenario(scenario)


class ExpectedRollbackError(RuntimeError):
    """A nested failure must not permit descriptor use in a failed operation."""


@pytest.mark.parametrize("owner", ["auth", "acl"])
def test_failed_nested_operation_rejects_cached_descriptors_and_recovers(
    owner: Owner,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        previous: list[NativeTables] = []

        async def failing() -> None:
            raise ExpectedRollbackError

        async def operation() -> None:
            previous.append(await case.tables(owner))
            with pytest.raises(ExpectedRollbackError):
                await case.uow.execute(failing)
            with pytest.raises(InactiveUnitOfWorkError):
                await case.tables(owner)

        with pytest.raises(NestedOperationFailedError):
            await case.uow.execute(operation)
        assert await case.uow.execute(lambda: case.tables(owner)) is not previous[0]

    run_identity_scenario(scenario)


@pytest.mark.parametrize("owner", ["auth", "acl"])
def test_native_reads_reuse_compiled_sql_without_changing_results(owner: Owner) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        hits: Counter[str] = Counter()
        engine = harness.database.engine
        needle = "auth_session" if owner == "auth" else "access_group_member"

        def capture(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            if statement.startswith("SELECT") and needle in statement:
                assert isinstance(context, DefaultExecutionContext)
                hits[str(context.cache_hit)] += 1

        async def operation() -> None:
            for _ in range(REPEATS):
                if owner == "auth":
                    assert (
                        await case.sessions.get_by_token(b"missing", lock=False) is None
                    )
                else:
                    assert await case.access.member_groups(case.administrator.id) == ()

        engine.clear_compiled_cache()
        event.listen(engine.sync_engine, "before_cursor_execute", capture)
        try:
            await case.uow.execute(operation, read=True)
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", capture)
        assert hits == {
            "CacheStats.CACHE_MISS": 1,
            "CacheStats.CACHE_HIT": REPEATS - 1,
        }

    run_identity_scenario(scenario)


def test_reused_auth_structure_does_not_cache_session_state() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        now = datetime.now(UTC)
        row = StoredSession(
            uuid4(),
            case.administrator.id,
            1,
            now,
            now,
            now + timedelta(hours=1),
            now + timedelta(hours=24),
        )
        token = b"x" * 32
        await case.uow.execute(lambda: case.sessions.create(row, token))

        async def operation() -> None:
            original = await case.tables("auth")
            assert await case.sessions.get_by_token(token, lock=False) == row
            await case.sessions.revoke(row.id, now)
            current = await case.sessions.get_by_token(token, lock=False)
            assert current is not None
            assert current.revoked_at == now
            assert await case.tables("auth") is original

        await case.uow.execute(operation)

    run_identity_scenario(scenario)


def test_reused_acl_structure_retains_policy_and_group_freshness() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        catalogue = await harness.container.get(AccessCatalogue)
        group = await catalogue.create(
            case.administrator.id, "Group", {"name": "Membership"}
        )
        bindings = await harness.container.get(AccessBindings)

        async def operation() -> None:
            original = await case.tables("acl")
            assert await case.access.active_groups(case.administrator.id) == ()
            revision = await case.access.revision()
            changed = await bindings.set(
                case.administrator.id,
                BindingChange(
                    "group_member",
                    group.id,
                    case.administrator.id,
                    revision,
                    enabled=True,
                ),
            )
            assert changed.changed
            assert await case.access.revision() == changed.revision
            assert changed.revision == revision + 1
            assert await case.access.active_groups(case.administrator.id) == (group.id,)
            assert await case.tables("acl") is original

        await case.uow.execute(operation)

    run_identity_scenario(scenario)
