"""Explicit producer policy inputs and safe source fallback on disposable PG/Redis."""

from __future__ import annotations

import asyncio
import json
import os
from contextlib import asynccontextmanager
from dataclasses import dataclass, replace
from time import perf_counter
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy import event

from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import Permission, PolicyState
from mp_crm.core.access.operation_state import account_in_operation
from mp_crm.core.cache import SharedCache
from mp_crm.core.cache.i_backend import CacheBackendError
from mp_crm.core.cache.policy_inputs_snapshot import (
    PolicyInputsCacheContext,
    decode_policy_inputs,
    encode_policy_inputs,
    policy_inputs_key,
)
from mp_crm.core.config import Settings
from mp_crm.core.contracts import InactiveUnitOfWorkError, IUnitOfWork
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.access.repository import AccessRepository
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from tests.test_access_postgres import (
    BUSINESS,
    Case,
    assign_test_role,
    current_policy_revision,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import password_value

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Awaitable, Callable

    import httpx
    from sqlalchemy.engine import Connection

    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.core.cache.key import CacheKey
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_TWO_BASE_INPUT_READS = 2
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


class CacheProbe:
    """Observe real cache calls and inject bounded transport faults, not grants."""

    def __init__(self, backend: RedisCacheBackend, uow: SqlAlchemyUnitOfWork) -> None:
        self.backend = backend
        self.uow = uow
        self.gets: list[str] = []
        self.puts: list[tuple[str, bytes]] = []
        self.block_get = False
        self.cancelled_gets = 0
        self.fail_get = False
        self.fail_put = False
        self.pause_next_put = False
        self.put_waiting = asyncio.Event()
        self.release_put = asyncio.Event()

    async def get(self, key: str, /) -> bytes | None:
        self.gets.append(key)
        if self.block_get:
            # Release the simulated stalled request only via its real cancellation.
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                self.cancelled_gets += 1
                raise
        if self.fail_get:
            raise CacheBackendError
        return await self.backend.get(key)

    async def put(self, key: str, value: bytes, ttl_ms: int, /) -> bool:
        with pytest.raises(InactiveUnitOfWorkError):
            _ = self.uow.session
        self.puts.append((key, value))
        if self.pause_next_put:
            self.pause_next_put = False
            self.put_waiting.set()
            await self.release_put.wait()
        if self.fail_put:
            raise CacheBackendError
        return await self.backend.put(key, value, ttl_ms)

    async def invalidate(self, key: str, /) -> bool:
        return await self.backend.invalidate(key)


@dataclass
class CacheFixture:
    case: Case
    harness: IdentityHarness
    policies: AccessRepository
    authorization: RecordAuthorization
    accounts: IAccountRepository
    uow: IUnitOfWork
    raw: SqlAlchemyUnitOfWork
    cache: SharedCache
    probe: CacheProbe
    namespace: str

    async def resolve(
        self, actor: UUID | None = None, *, read: bool = True
    ) -> RecordDecision:
        return await self.uow.execute(
            lambda: self.authorization.resolve(actor or self.case.member_id, BUSINESS),
            read=read,
        )

    async def warm(self, actor: UUID | None = None) -> None:
        """Independent producer page for exactly this actor; never a reader fill."""
        identity = actor or self.case.member_id
        await self.uow.execute(
            lambda: self.policies.warm_policy_inputs_page(
                UUID(int=identity.int - 1), limit=1
            ),
            read=True,
        )

    def current_key(self) -> CacheKey:
        payload = json.loads(self.probe.puts[-1][1])
        context = PolicyInputsCacheContext(
            self.case.member_id, payload["policy_revision"], payload["schema_revision"]
        )
        return policy_inputs_key(context)


@asynccontextmanager
async def cache_fixture(
    client: httpx.AsyncClient,
    harness: IdentityHarness,
    *,
    enabled: bool = True,
    io_budget: float = 1,
    ttl: float = 30,
) -> AsyncGenerator[CacheFixture]:
    url = _REDIS_URL
    if not url:
        pytest.skip("MP_CRM_TEST_REDIS_URL must name the disposable Redis")
    case = await setup_access_scenario(client, harness)
    await permission_rules(
        harness,
        case,
        Permission(BUSINESS, "read", "all"),
        Permission(BUSINESS, "update", "all"),
        Permission(BUSINESS, "read", "denied", "secret"),
    )
    await assign_test_role(harness, case)
    raw = await harness.container.get(SqlAlchemyUnitOfWork)
    policies = AccessRepository(raw, await harness.container.get(Registry))
    namespace = f"policy_test_{uuid4().hex}"
    backend = RedisCacheBackend(
        Settings.model_validate(
            {"cache_redis_url": url, "cache_timeout_seconds": io_budget}
        )
    )
    probe = CacheProbe(backend, raw)
    cache = SharedCache(probe, namespace, io_budget)
    if enabled:
        policies.configure_policy_inputs_cache(
            cache, ttl_seconds=ttl, timeout_seconds=io_budget
        )
    accounts = await harness.container.get(IAccountRepository)
    try:
        yield CacheFixture(
            case,
            harness,
            policies,
            RecordAuthorization(accounts, policies),
            accounts,
            await harness.container.get(IUnitOfWork),
            raw,
            cache,
            probe,
            namespace,
        )
    finally:
        try:
            for key in set(probe.gets) | {key for key, _value in probe.puts}:
                await backend.invalidate(key)
        finally:
            await backend.close()


async def measure_resolve(
    fixture: CacheFixture, *, read: bool = True
) -> tuple[RecordDecision, tuple[str, ...], float]:
    return await measure_operation(
        fixture,
        lambda: fixture.authorization.resolve(fixture.case.member_id, BUSINESS),
        read=read,
    )


async def measure_operation[T](
    fixture: CacheFixture, operation: Callable[[], Awaitable[T]], *, read: bool = True
) -> tuple[T, tuple[str, ...], float]:
    statements: list[str] = []

    def record(
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: object,
        _executemany: object,
    ) -> None:
        statements.append(statement)

    engine = fixture.harness.database.engine.sync_engine
    event.listen(engine, "before_cursor_execute", record)
    started = perf_counter()
    try:
        result = await fixture.uow.execute(operation, read=read)
        return result, tuple(statements), (perf_counter() - started) * 1000
    finally:
        event.remove(engine, "before_cursor_execute", record)


def assert_equivalent(first: RecordDecision, second: RecordDecision) -> None:
    # RelationGraph is recreated per operation; compare security and projection
    # behavior, not its Python identity.
    assert first.policy == second.policy
    assert first.groups == second.groups
    assert first.definition == second.definition
    assert first.model_revision == second.model_revision
    assert first.administrator == second.administrator
    for field in first.definition.fields:
        assert first.field_readable(field.key) == second.field_readable(field.key)
        assert first.field_writable(field.key, "update") == second.field_writable(
            field.key, "update"
        )


def test_disabled_preserves_sql_and_enabled_hit_removes_only_two_inputs() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness, enabled=False) as fixture:
            ordinary, disabled_sql, _elapsed = await measure_resolve(fixture)
            repeated, repeat_sql, _elapsed = await measure_resolve(fixture)
            assert_equivalent(ordinary, repeated)
            assert disabled_sql == repeat_sql
            assert fixture.probe.gets == fixture.probe.puts == []
            with pytest.raises(RuntimeError, match="before repository use"):
                fixture.policies.configure_policy_inputs_cache(
                    fixture.cache, ttl_seconds=30, timeout_seconds=1
                )

            policies = AccessRepository(
                fixture.raw, await harness.container.get(Registry)
            )
            policies.configure_policy_inputs_cache(
                fixture.cache, ttl_seconds=30, timeout_seconds=1
            )
            with pytest.raises(RuntimeError, match="configured once"):
                policies.configure_policy_inputs_cache(
                    fixture.cache, ttl_seconds=30, timeout_seconds=1
                )
            fixture.policies = policies
            fixture.authorization = RecordAuthorization(fixture.accounts, policies)
            cold, cold_sql, _elapsed = await measure_resolve(fixture)
            assert fixture.probe.puts == []
            await fixture.warm()
            warm, warm_sql, _elapsed = await measure_resolve(fixture)
            assert_equivalent(cold, warm)
            assert_equivalent(cold, ordinary)
            assert not warm.field_readable("secret")
            assert warm.field_writable("name", "update")
            assert len(cold_sql) == len(disabled_sql)
            assert len(warm_sql) == len(disabled_sql) - _TWO_BASE_INPUT_READS
            assert len(fixture.probe.gets) == _TWO_BASE_INPUT_READS
            assert len(fixture.probe.puts) == 1
            removed = [sql for sql in cold_sql if sql not in warm_sql]
            assert len(removed) == _TWO_BASE_INPUT_READS
            assert all(
                "access_role_permission" in sql or "access_group_member" in sql
                for sql in removed
            )

    run_http_scenario(scenario)


@pytest.mark.parametrize("mode", ["write", "admin", "groups", "policy", "unguarded"])
def test_preserves_natural_queries_and_does_not_force_both_sources(mode: str) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness) as fixture:

            async def operation() -> None:
                if mode in {"write", "admin"}:
                    actor = (
                        fixture.case.admin_id
                        if mode == "admin"
                        else fixture.case.member_id
                    )
                    await fixture.authorization.resolve(actor, BUSINESS)
                elif mode == "groups":
                    assert (
                        await fixture.policies.active_groups(fixture.case.member_id)
                        == ()
                    )
                else:
                    if mode == "policy":
                        await account_in_operation(
                            fixture.case.member_id, fixture.accounts, fixture.policies
                        )
                    await fixture.policies.effective_policy(fixture.case.member_id)

            _result, statements, _elapsed = await measure_operation(
                fixture, operation, read=mode != "write"
            )
            assert fixture.probe.puts == []
            assert len(fixture.probe.gets) == (1 if mode == "policy" else 0)
            policy_reads = [
                sql for sql in statements if "access_role_permission" in sql
            ]
            group_reads = [
                sql
                for sql in statements
                if "access_group_member" in sql and "access_role_permission" not in sql
            ]
            assert len(policy_reads) == (0 if mode in {"admin", "groups"} else 1)
            assert len(group_reads) == (1 if mode in {"write", "groups"} else 0)
            if mode == "groups":
                assert not any("mp_access_schema" in sql for sql in statements)

    run_http_scenario(scenario)


def test_explicit_warm_waits_for_outer_commit_and_rollback_discards_it() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness) as fixture:

            async def cancelled() -> None:
                await fixture.warm()
                assert fixture.probe.puts == []
                raise asyncio.CancelledError

            with pytest.raises(asyncio.CancelledError):
                await fixture.uow.execute(cancelled, read=True)
            assert fixture.probe.puts == []

            async def nested() -> None:
                await fixture.uow.execute(fixture.warm)
                assert fixture.probe.puts == []

            await fixture.uow.execute(nested, read=True)
            assert len(fixture.probe.puts) == 1
            assert await fixture.cache.get(fixture.current_key()) is not None

    run_http_scenario(scenario)


@pytest.mark.parametrize("fault", ["get", "put", "timeout"])
def test_outage_is_pg_fallback_with_one_total_budget(fault: str) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness, io_budget=0.04) as fixture:
            fixture.probe.fail_get = fault == "get"
            fixture.probe.fail_put = fault == "put"
            if fault == "put":
                await fixture.warm()
            fixture.probe.block_get = fault == "timeout"
            decision, statements, _elapsed = await measure_resolve(fixture)
            assert decision.field_writable("name", "update")
            assert any("access_role_permission" in sql for sql in statements)
            assert len(fixture.probe.gets) == 1
            if fault == "timeout":
                assert fixture.probe.puts == []
                assert fixture.probe.cancelled_gets == 1
            else:
                assert fixture.cache.metrics().errors >= 1

    run_http_scenario(scenario)


@pytest.mark.parametrize(
    "corruption",
    ["malformed", "actor", "revision", "schema", "fallback", "empty-role"],
)
def test_malformed_or_wrong_context_and_nonproducer_payload_fall_back(
    corruption: str,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness) as fixture:
            await fixture.warm()
            key = fixture.current_key()
            _storage, payload = fixture.probe.puts[-1]
            data = json.loads(payload)
            if corruption == "malformed":
                payload = b"not-json"
            elif corruption == "actor":
                data["actor_id"] = str(uuid4())
            elif corruption == "revision":
                data["policy_revision"] += 1
            elif corruption == "schema":
                data["schema_revision"] += 1
            elif corruption == "empty-role":
                data["roles"].append([])
            else:
                data["roles"] = []
            if corruption != "malformed":
                payload = json.dumps(data).encode()
            assert await fixture.cache.put(key, payload, ttl_seconds=30)
            decision, statements, _elapsed = await measure_resolve(fixture)
            assert not decision.field_readable("secret")
            assert any("access_role_permission" in sql for sql in statements)
            assert any("access_group_member" in sql for sql in statements)

    run_http_scenario(scenario)


async def create_second_actor(fixture: CacheFixture, *, own_role: bool = False) -> UUID:
    administration = await fixture.harness.container.get(UserAdministration)
    other = await administration.create(
        fixture.case.admin_id,
        email="second@example.com",
        display_name="Second",
        password=password_value(),
    )
    role_id = fixture.case.role_id
    if own_role:
        catalogue = await fixture.harness.container.get(AccessCatalogue)
        role = await catalogue.create(fixture.case.admin_id, "Role", {"name": "Reader"})
        role_id = role.id
        await permission_rules(
            fixture.harness,
            fixture.case,
            Permission(BUSINESS, "read", "all"),
            role=role_id,
        )
    bindings = await fixture.harness.container.get(AccessBindings)
    await bindings.set(
        fixture.case.admin_id,
        BindingChange(
            "user_role",
            other.id,
            role_id,
            await current_policy_revision(fixture.harness),
            enabled=True,
        ),
    )
    return other.id


def test_two_actors_share_one_deadline_and_exhaustion_skips_further_io() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness, io_budget=0.04) as fixture:
            other = await create_second_actor(fixture)
            fixture.probe.block_get = True

            async def operation() -> None:
                first = await fixture.authorization.resolve(
                    fixture.case.member_id, BUSINESS
                )
                second = await fixture.authorization.resolve(other, BUSINESS)
                assert first.field_writable("name", "update")
                assert second.field_writable("name", "update")

            _result, statements, _elapsed = await measure_operation(fixture, operation)
            assert len(fixture.probe.gets) == 1
            assert fixture.probe.puts == []
            assert (
                len([sql for sql in statements if "access_role_permission" in sql])
                == _TWO_BASE_INPUT_READS
            )
            assert fixture.probe.cancelled_gets == 1

    run_http_scenario(scenario)


def test_two_actor_hits_keep_actor_specific_policy_and_operation_lifetime() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness) as fixture:
            other = await create_second_actor(fixture, own_role=True)
            await fixture.warm()
            await fixture.warm(other)
            await fixture.resolve()
            await fixture.resolve(other)
            assert len(fixture.probe.puts) == _TWO_BASE_INPUT_READS
            first_key, second_key = [key for key, _payload in fixture.probe.puts]
            assert first_key != second_key
            gets = len(fixture.probe.gets)

            async def operation() -> None:
                first = await fixture.authorization.resolve(
                    fixture.case.member_id, BUSINESS
                )
                second = await fixture.authorization.resolve(other, BUSINESS)
                assert not first.field_readable("secret")
                assert first.field_writable("name", "update")
                assert second.field_readable("secret")
                assert not second.field_writable("name", "update")
                assert (
                    await fixture.authorization.resolve(
                        fixture.case.member_id, BUSINESS
                    )
                    is first
                )

            await fixture.uow.execute(operation, read=True)
            assert fixture.probe.gets[gets:] == [first_key, second_key]
            assert len(fixture.probe.puts) == _TWO_BASE_INPUT_READS

    run_http_scenario(scenario)


def test_empty_pg_policy_with_no_explicit_roles_is_a_valid_source_hit() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness) as fixture:
            administration = await harness.container.get(UserAdministration)
            other = await administration.create(
                fixture.case.admin_id,
                email="unassigned@example.com",
                display_name="Unassigned",
                password=password_value(),
            )

            async def operation() -> PolicyState:
                await account_in_operation(other.id, fixture.accounts, fixture.policies)
                policy = await fixture.policies.effective_policy(other.id)
                assert await fixture.policies.active_groups(other.id) == ()
                return policy

            await fixture.warm(other.id)
            first = await fixture.uow.execute(operation, read=True)
            second, statements, _elapsed = await measure_operation(fixture, operation)
            assert first == second
            assert first.permissions == first.roles == ()
            assert len(fixture.probe.puts) == 1
            assert not any("access_role_permission" in sql for sql in statements)
            with pytest.raises(AccessDeniedError):
                await fixture.resolve(other.id)

    run_http_scenario(scenario)


def test_late_postcommit_fill_does_not_hold_fences_or_replace_current_policy() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness) as fixture:
            fixture.probe.pause_next_put = True
            original = await fixture.resolve()
            first = asyncio.create_task(fixture.warm())
            try:
                await asyncio.wait_for(fixture.probe.put_waiting.wait(), 1)
                old_key = fixture.current_key()
                # This write needs the exclusive calculation/IAM fences. It
                # completes while the old read is awaiting external cache fill.
                await permission_rules(
                    harness, fixture.case, Permission(BUSINESS, "read", "all")
                )
                await fixture.warm()
                current = await fixture.resolve()
                new_key = fixture.current_key()
                assert new_key != old_key
                assert not current.field_writable("name", "update")
                fixture.probe.release_put.set()
                await first
                assert original.field_writable("name", "update")
                assert_equivalent(await fixture.resolve(), current)
            finally:
                fixture.probe.release_put.set()
                if not first.done():
                    first.cancel()
                    await asyncio.gather(first, return_exceptions=True)

    run_http_scenario(scenario)


def test_committed_policy_revision_selects_new_key_and_late_put_cannot_revert() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness) as fixture:
            await fixture.warm()
            original = await fixture.resolve()
            old_key, old_payload = fixture.current_key(), fixture.probe.puts[-1][1]
            await permission_rules(
                harness, fixture.case, Permission(BUSINESS, "read", "all")
            )
            await fixture.warm()
            restricted = await fixture.resolve()
            assert restricted.policy.revision > original.policy.revision
            assert not restricted.field_writable("name", "update")
            new_key = fixture.current_key()
            assert new_key != old_key
            assert await fixture.cache.put(old_key, old_payload, ttl_seconds=30)
            current, statements, _elapsed = await measure_resolve(fixture)
            assert_equivalent(current, restricted)
            assert not any("access_role_permission" in sql for sql in statements)
            await assign_test_role(harness, fixture.case, enabled=False)
            with pytest.raises(AccessDeniedError):
                await fixture.resolve()

    run_http_scenario(scenario)


def test_current_account_block_and_admin_state_are_not_cached() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness) as fixture:
            await fixture.resolve()
            await fixture.resolve()
            reader = await harness.container.get(RecordReader)
            user = await fixture.uow.execute(
                lambda: reader.get("User", fixture.case.member_id), read=True
            )
            administration = await harness.container.get(UserAdministration)
            await administration.set_blocked(
                fixture.case.admin_id,
                fixture.case.member_id,
                user.version,
                blocked=True,
            )
            gets = len(fixture.probe.gets)
            with pytest.raises(AccessDeniedError):
                await fixture.resolve()
            assert len(fixture.probe.gets) == gets

    run_http_scenario(scenario)


def test_group_membership_and_disable_follow_current_pg_marker() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness) as fixture:
            await fixture.resolve()
            bindings = await harness.container.get(AccessBindings)
            await bindings.set(
                fixture.case.admin_id,
                BindingChange(
                    "group_member",
                    fixture.case.group_id,
                    fixture.case.member_id,
                    await current_policy_revision(harness),
                    enabled=True,
                ),
            )
            joined = await fixture.resolve()
            assert joined.groups == (fixture.case.group_id,)
            assert (await fixture.resolve()).groups == joined.groups
            reader = await harness.container.get(RecordReader)
            group = await fixture.uow.execute(
                lambda: reader.get("Group", fixture.case.group_id), read=True
            )
            catalogue = await harness.container.get(AccessCatalogue)
            await catalogue.set_disabled(
                fixture.case.admin_id,
                "Group",
                fixture.case.group_id,
                group.version,
                disabled=True,
            )
            assert (await fixture.resolve()).groups == ()

    run_http_scenario(scenario)


def test_schema_context_and_expiry_force_pg_without_using_dto_as_revision() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        async with cache_fixture(client, harness, ttl=0.08) as fixture:
            await fixture.warm()
            decision = await fixture.resolve()
            payload = fixture.probe.puts[-1][1]
            data = json.loads(payload)
            context = PolicyInputsCacheContext(
                fixture.case.member_id,
                decision.policy.revision,
                data["schema_revision"],
            )
            assert (
                decode_policy_inputs(payload, replace(context, schema_revision=99))
                is None
            )
            wrong = replace(context, schema_revision=context.schema_revision + 1)
            assert await fixture.cache.put(
                policy_inputs_key(wrong),
                encode_policy_inputs(
                    PolicyState(decision.policy.revision, ()), (), wrong
                ),
                ttl_seconds=0.08,
            )
            # The real marker still selects its current key, not that wrong entry.
            assert_equivalent(await fixture.resolve(), decision)
            await asyncio.sleep(0.1)
            expired, statements, _elapsed = await measure_resolve(fixture)
            assert_equivalent(expired, decision)
            assert any("access_role_permission" in sql for sql in statements)

    run_http_scenario(scenario)
