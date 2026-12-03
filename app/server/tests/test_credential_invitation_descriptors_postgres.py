"""Native credentials/invites descriptors keep the existing applied UoW owner."""

from __future__ import annotations

import asyncio
import json
from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from time import perf_counter
from typing import TYPE_CHECKING, Literal, cast

import pytest
from sqlalchemy import Table, event
from sqlalchemy.engine.default import DefaultExecutionContext

from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.contracts import (
    ConcurrentUnitOfWorkError,
    InactiveUnitOfWorkError,
    NestedOperationFailedError,
)
from mp_crm.core.identity.invitations import Invitation
from mp_crm.orm import query_tables as descriptors_module
from mp_crm.orm.auth import invitation_repository as invitation_module
from mp_crm.orm.auth.invitation_repository import InvitationRepository
from mp_crm.orm.auth.session_repository import SessionRepository
from mp_crm.orm.auth.tables import AuthenticationTables, authentication_tables
from mp_crm.orm.identity import credential_repository as credential_module
from mp_crm.orm.identity.credential_repository import CredentialRepository
from mp_crm.orm.identity.tables import identity_tables
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import record_table
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy import MetaData
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.records.models import ObjectDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
REPEATS = 5
READ_SHAPES = 3
NATIVE_TABLES = 9
NATIVE_METADATA = 3
type Owner = Literal["credentials", "registration", "password_reset"]


class CredentialProbe(CredentialRepository):
    async def structure(self) -> Table:
        return await self._table()


class InvitationProbe(InvitationRepository):
    async def structure(
        self, purpose: Literal["registration", "password_reset"]
    ) -> Table:
        return await self._table(purpose)


@dataclass(frozen=True)
class Case:
    uow: SqlAlchemyUnitOfWork
    registry: Registry
    credentials: CredentialProbe
    invitations: InvitationProbe
    registration: Invitation
    reset: Invitation

    async def table(self, owner: Owner) -> Table:
        if owner == "credentials":
            return await self.credentials.structure()
        return await self.invitations.structure(owner)


async def prepare(harness: IdentityHarness) -> Case:
    admin = await harness.bootstrap()
    uow = await harness.container.get(SqlAlchemyUnitOfWork)
    registry = await harness.container.get(Registry)
    now = datetime.now(UTC)
    registration = Invitation(admin.id, b"r" * 32, now, now + timedelta(days=1))
    reset = Invitation(
        admin.id,
        b"p" * 32,
        now,
        now + timedelta(days=1),
        purpose="password_reset",
        credential_version=1,
    )
    case = Case(
        uow,
        registry,
        CredentialProbe(uow, registry),
        InvitationProbe(uow, registry),
        registration,
        reset,
    )

    async def seed() -> None:
        await case.invitations.insert(registration)
        await case.invitations.insert(reset)

    await uow.execute(seed)
    return case


@dataclass
class Allocations:
    users: list[Table] = field(default_factory=list[Table])
    credentials: list[tuple[Table, Table]] = field(
        default_factory=list[tuple[Table, Table]]
    )
    authentication: list[AuthenticationTables] = field(
        default_factory=list[AuthenticationTables]
    )

    def user(
        self, definition: ObjectDefinition, metadata: MetaData | None = None
    ) -> Table:
        table = record_table(definition, metadata)
        self.users.append(table)
        return table

    def credential(self, user: Table) -> tuple[Table, Table]:
        tables = identity_tables(user)
        self.credentials.append(tables)
        return tables

    def auth(self, user: Table) -> AuthenticationTables:
        tables = authentication_tables(user)
        self.authentication.append(tables)
        return tables

    def install(self, patch: pytest.MonkeyPatch) -> None:
        # Record baseline before the imported factory calls are removed. The
        # extra unused module attribute after migration changes no query path.
        patch.setattr(credential_module, "record_table", self.user, raising=False)
        patch.setattr(invitation_module, "record_table", self.user, raising=False)
        patch.setattr(descriptors_module, "record_table", self.user)
        patch.setattr(credential_module, "identity_tables", self.credential)
        patch.setattr(invitation_module, "authentication_tables", self.auth)

    def payload(self) -> dict[str, int]:
        private = [table for pair in self.credentials for table in pair]
        private.extend(
            table
            for auth in self.authentication
            for table in (
                auth.marker,
                auth.sessions,
                auth.csrf,
                auth.throttle,
                auth.invitations,
                auth.password_resets,
            )
        )
        tables = self.users + private
        return {
            "userFactories": len(self.users),
            "credentialFactories": len(self.credentials),
            "authenticationFactories": len(self.authentication),
            "nativeTables": len(tables),
            "nativeMetadata": len({id(table.metadata) for table in tables}),
            "userNativeTypes": sum(len(table.c) for table in self.users),
        }


def test_actual_native_reads_allocation_and_compiled_sql_baseline() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        sql: Counter[str] = Counter()
        hits: Counter[str] = Counter()
        statements: list[str] = []
        allocations = Allocations()

        def capture(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            sql["all"] += 1
            if statement.startswith("SELECT") and any(
                name in statement
                for name in (
                    "auth_credential",
                    "auth_invitation",
                    "auth_password_reset",
                )
            ):
                assert isinstance(context, DefaultExecutionContext)
                hits[str(context.cache_hit)] += 1
                statements.append(statement)

        async def operation() -> None:
            for _ in range(REPEATS):
                assert (
                    await case.credentials.get_hash(case.registration.user_id)
                    is not None
                )
                assert (
                    await case.invitations.for_user(case.registration.user_id)
                    == case.registration
                )
                assert (
                    await case.invitations.get(
                        case.reset.token_hash, purpose="password_reset"
                    )
                    == case.reset
                )

        engine = harness.database.engine
        engine.clear_compiled_cache()
        event.listen(engine.sync_engine, "before_cursor_execute", capture)
        started = perf_counter()
        try:
            with pytest.MonkeyPatch.context() as patch:
                allocations.install(patch)
                await case.uow.execute(operation, read=True)
        finally:
            elapsed_ms = (perf_counter() - started) * 1000
            event.remove(engine.sync_engine, "before_cursor_execute", capture)
        assert len(statements) == REPEATS * 3
        assert len(set(statements)) == READ_SHAPES
        assert hits == {
            "CacheStats.CACHE_MISS": READ_SHAPES,
            "CacheStats.CACHE_HIT": (REPEATS - 1) * READ_SHAPES,
        }
        assert allocations.payload() == {
            "userFactories": 1,
            "credentialFactories": 1,
            "authenticationFactories": 1,
            "nativeTables": NATIVE_TABLES,
            "nativeMetadata": NATIVE_METADATA,
            "userNativeTypes": len(allocations.users[0].c),
        }
        print(  # noqa: T201 - ignored evidence, SQL contains no parameter values
            json.dumps(
                {
                    "scope": "same UoW 5 credential + 5 invite + 5 reset reads",
                    "redis": "not configured",
                    "allocations": allocations.payload(),
                    "sqlCount": sql["all"],
                    "nativeReadSql": len(statements),
                    "cache": dict(hits),
                    "operationWallMs": round(elapsed_ms, 3),
                    "sql": list(dict.fromkeys(statements)),
                }
            )
        )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("owner", ["credentials", "registration", "password_reset"])
def test_reuse_is_limited_to_transaction_and_schema_generation(owner: Owner) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> tuple[Table, Table]:
            first = await case.table(owner)
            assert await case.table(owner) is first
            case.registry.invalidate(await case.uow.session.connection())
            second = await case.table(owner)
            assert second is not first
            assert await case.table(owner) is second
            return first, second

        first, second = await case.uow.execute(operation)
        third, fourth = await case.uow.execute(operation)
        assert third is not first
        assert third is not second
        assert fourth is not third

    run_identity_scenario(scenario)


@pytest.mark.parametrize("owner", ["credentials", "registration", "password_reset"])
def test_cached_tables_still_enforce_task_and_active_uow(owner: Owner) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> None:
            first = await case.table(owner)
            with pytest.raises(ConcurrentUnitOfWorkError):
                await asyncio.create_task(case.table(owner))
            assert await case.table(owner) is first

        await case.uow.execute(operation)
        with pytest.raises(InactiveUnitOfWorkError):
            await case.table(owner)

    run_identity_scenario(scenario)


class ExpectedRollbackError(RuntimeError):
    """Test-only requested failure after actual transactional publication."""


@pytest.mark.parametrize("owner", ["credentials", "registration", "password_reset"])
def test_failed_nested_operations_reject_cached_descriptors(owner: Owner) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        previous: list[Table] = []

        async def fail() -> None:
            raise ExpectedRollbackError

        async def operation() -> None:
            previous.append(await case.table(owner))
            with pytest.raises(ExpectedRollbackError):
                await case.uow.execute(fail)
            with pytest.raises(InactiveUnitOfWorkError):
                await case.table(owner)

        with pytest.raises(NestedOperationFailedError):
            await case.uow.execute(operation)
        assert await case.uow.execute(lambda: case.table(owner)) is not previous[0]

    run_identity_scenario(scenario)


async def publish_extra_user_field(harness: IdentityHarness, case: Case) -> None:
    definition = await case.registry.get(case.uow.session, "User")
    document = json.loads(definition.snapshot)
    fields = cast("dict[str, object]", document["fields"])
    fields["fixtureNote"] = {"type": "short_text"}
    applier = await harness.container.get(SchemaApplier)
    await applier.apply_definitions(
        await case.uow.session.connection(), [parse_definition(document)]
    )


def user_descriptor(table: Table) -> Table:
    return next(iter(table.c.user_id.foreign_keys)).column.table


@pytest.mark.parametrize("owner", ["credentials", "registration", "password_reset"])
def test_actual_publication_refreshes_native_user_identity(owner: Owner) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> None:
            first = await case.table(owner)
            assert "fixtureNote" not in user_descriptor(first).c
            await publish_extra_user_field(harness, case)
            second = await case.table(owner)
            assert second is not first
            assert "fixtureNote" in user_descriptor(second).c
            assert user_descriptor(second) is await case.registry.table(
                case.uow.session, await case.registry.get(case.uow.session, "User")
            )
            assert (
                await case.invitations.for_user(case.registration.user_id)
                == case.registration
            )
            assert (
                await case.credentials.get_hash(case.registration.user_id) is not None
            )

        await case.uow.execute(operation)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("owner", ["credentials", "registration", "password_reset"])
def test_rolled_back_publication_does_not_retain_candidate_tables(owner: Owner) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        candidate: list[Table] = []

        async def operation() -> None:
            await case.table(owner)
            await publish_extra_user_field(harness, case)
            candidate.append(await case.table(owner))
            assert "fixtureNote" in user_descriptor(candidate[0]).c
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await case.uow.execute(operation)
        restored = await case.uow.execute(lambda: case.table(owner))
        assert restored is not candidate[0]
        assert "fixtureNote" not in user_descriptor(restored).c

    run_identity_scenario(scenario)


class SessionProbe(SessionRepository):
    async def structures(self) -> AuthenticationTables:
        return await self._tables()


@pytest.mark.parametrize("first_owner", ["sessions", "invitations"])
def test_invites_share_existing_session_descriptor_owner(first_owner: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        sessions = SessionProbe(
            case.uow, case.registry, await harness.container.get(AuthenticationPolicy)
        )

        async def operation() -> None:
            if first_owner == "invitations":
                await case.invitations.structure("registration")
            shared = await sessions.structures()
            assert (
                await case.invitations.structure("registration") is shared.invitations
            )
            assert (
                await case.invitations.structure("password_reset")
                is shared.password_resets
            )
            assert await sessions.structures() is shared

        await case.uow.execute(operation)

    run_identity_scenario(scenario)


def test_cached_descriptors_do_not_cache_credentials_or_invitation_values() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        changed_at = datetime.now(UTC)

        async def operation() -> None:
            before = await case.credentials.get_hash(case.registration.user_id)
            assert before is not None
            replacement = "fixture-new-hash"
            await case.credentials.replace(case.registration.user_id, replacement)
            assert (
                await case.credentials.get_hash(case.registration.user_id)
                == replacement
            )
            assert (
                await case.invitations.get(case.registration.token_hash)
                == case.registration
            )
            await case.invitations.consume(case.registration.token_hash, changed_at)
            consumed = await case.invitations.get(case.registration.token_hash)
            assert consumed is not None
            assert consumed.consumed_at == changed_at
            assert consumed.encrypted_token is None
            assert (
                await case.invitations.get(
                    case.reset.token_hash, purpose="password_reset"
                )
                == case.reset
            )

        await case.uow.execute(operation)

    run_identity_scenario(scenario)
