"""Fresh actor-only authentication shares the full-profile transaction kernel."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from datetime import timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING, Literal

import pytest
from sqlalchemy import delete, event, func, text, update

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.models import Permission
from mp_crm.core.auth.errors import AuthenticationRequiredError, CsrfRejectedError
from mp_crm.core.auth.i_session_repository import ISessionRepository
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.auth.models import (
    AuthenticatedSession,
    SessionAuthenticationState,
    SessionGrant,
    StoredSession,
)
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.auth.session_lifecycle import SessionLifecycle
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import current_context
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.identity.password_reset import PasswordReset
from mp_crm.core.identity.record_accounts import RecordAccounts
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.auth.session_repository import SessionRepository
from mp_crm.orm.auth.tables import authentication_tables
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.models import RecordResult
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.security.auth_tokens import token_digest
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from uuid import UUID

    import httpx
    from sqlalchemy.engine import Connection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_FULL_AUTH_ACL_USER_READS = 2
_STALE_HEARTBEAT = (
    "UPDATE auth_session SET last_seen_at = last_seen_at - INTERVAL '2 minutes'"
)


async def sql_sample[T](
    harness: IdentityHarness, operation: Callable[[], Awaitable[T]]
) -> tuple[T, list[str]]:
    statements: list[str] = []

    def observe(
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: object,
        _many: object,
    ) -> None:
        statements.append(statement)

    engine = harness.database.engine.sync_engine
    event.listen(engine, "before_cursor_execute", observe)
    try:
        return await operation(), statements
    finally:
        event.remove(engine, "before_cursor_execute", observe)


def test_actor_auth_removes_one_roundtrip_with_existing_authorization() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission(BUSINESS, "read", "all"))
        await assign_test_role(harness, case)
        token = case.member_headers["Cookie"].split("=", 1)[1]
        access = await harness.container.get(SessionAccess)
        authorization = await harness.container.get(RecordAuthorization)

        async def actor(actor_id: UUID) -> UUID:
            context = current_context()
            assert context.actor_user_id == context.effective_user_id == actor_id
            assert (await authorization.resolve(actor_id, BUSINESS)).allows("read")
            return actor_id

        async def full(context: AuthenticatedSession) -> UUID:
            assert isinstance(context.user, RecordResult)
            return await actor(context.user.id)

        await access.execute(token, full, read=True)
        await access.execute_actor(token, actor, read=True)
        old_sql: list[str] = []
        new_sql: list[str] = []
        for _ in range(3):
            old_id, old_sql = await sql_sample(
                harness, lambda: access.execute(token, full, read=True)
            )
            new_id, new_sql = await sql_sample(
                harness, lambda: access.execute_actor(token, actor, read=True)
            )
            assert old_id == new_id == case.member_id
            assert len(new_sql) == len(old_sql) - 1
            old_user = [
                sql
                for sql in old_sql
                if 'FROM record_identity JOIN "record_User"' in sql
            ]
            new_user = [
                sql
                for sql in new_sql
                if 'FROM record_identity JOIN "record_User"' in sql
            ]
            assert len(old_user) == _FULL_AUTH_ACL_USER_READS
            assert len(new_user) == 1
            auth_sql = next(sql for sql in new_sql if "FROM auth_session JOIN" in sql)
            assert "FOR UPDATE" not in auth_sql
            assert '"record_User"."displayName"' not in auth_sql
            assert "record_identity.object_id =" in auth_sql
        print(  # noqa: T201 - bounded SQL evidence, no values or token parameters.
            json.dumps(
                {"full_auth_acl_sql": len(old_sql), "actor_auth_acl_sql": len(new_sql)}
            )
        )

    run_http_scenario(scenario)


@pytest.mark.parametrize(
    "change",
    [
        "revoke",
        "rotate",
        "idle",
        "absolute",
        "credentials",
        "block",
        "deleted",
        "csrf",
        "wrong_object",
    ],
)
def test_actor_auth_checks_current_pg_state(change: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        login = await harness.container.get(LoginService)
        grant = await login.login("admin@example.com", password_value(), "test")
        access = await harness.container.get(SessionAccess)
        lifecycle = await harness.container.get(SessionLifecycle)
        if change == "revoke":
            await lifecycle.logout(grant.token, grant.csrf_token)
        elif change == "rotate":
            await lifecycle.rotate(grant.token, grant.csrf_token)
        else:
            registry = await harness.container.get(Registry)
            async with harness.database.engine.begin() as connection:
                definition = await registry.get(connection, "User")
                user = record_table(definition)
                tables = authentication_tables(user)
                if change == "csrf":
                    await connection.execute(delete(tables.csrf))
                elif change in {"idle", "absolute"}:
                    values = {"idle_expires_at": func.now() - timedelta(seconds=1)}
                    if change == "absolute":
                        values["absolute_expires_at"] = func.now() - timedelta(
                            seconds=1
                        )
                    await connection.execute(update(tables.sessions).values(**values))
                elif change == "deleted":
                    await connection.execute(
                        update(identity_table)
                        .where(identity_table.c.id == grant.context.user.id)
                        .values(deleted_at=func.now())
                    )
                elif change == "wrong_object":
                    group = await registry.get(connection, "Group")
                    await connection.execute(
                        update(identity_table)
                        .where(identity_table.c.id == grant.context.user.id)
                        .values(object_id=group.id)
                    )
                else:
                    version = grant.context.session.credential_version + 1
                    await connection.execute(
                        update(user)
                        .where(user.c.record_id == grant.context.user.id)
                        .values(
                            **(
                                {"blockedAt": func.now()}
                                if change == "block"
                                else {"credentialVersion": version}
                            )
                        )
                    )

        async def rejected(_actor_id: UUID) -> None:
            pytest.fail("Changed authentication state cannot enter the callback")

        error = CsrfRejectedError if change == "csrf" else AuthenticationRequiredError
        with pytest.raises(error):
            await access.execute_actor(
                grant.token, rejected, csrf_token=grant.csrf_token, mutation=True
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("idle", [False, True])
def test_actor_reads_share_fence_without_session_serialization(*, idle: bool) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        grant = await (await harness.container.get(LoginService)).login(
            "admin@example.com", password_value(), "test"
        )
        if idle:
            async with harness.database.engine.begin() as connection:
                await connection.execute(text(_STALE_HEARTBEAT))
        access = await harness.container.get(SessionAccess)
        entered: asyncio.Queue[None] = asyncio.Queue()
        release = asyncio.Event()

        async def hold(actor_id: UUID) -> None:
            assert actor_id == grant.context.user.id
            entered.put_nowait(None)
            await release.wait()

        tasks = [
            asyncio.create_task(access.execute_actor(grant.token, hold, read=True))
            for _ in range(2)
        ]
        try:
            for _ in tasks:
                await asyncio.wait_for(entered.get(), 2)
        finally:
            release.set()
            await asyncio.gather(*tasks)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("action", ["logout", "rotate", "block", "reset", "replace"])
def test_actor_read_fences_auth_changes(
    action: Literal["logout", "rotate", "block", "reset", "replace"],
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        users = await harness.container.get(UserAdministration)
        member = await users.create(
            admin.id,
            email="reader@example.com",
            display_name="Reader",
            password=password_value(),
        )
        login = await harness.container.get(LoginService)
        grant = await login.login("reader@example.com", password_value(), "test")
        access = await harness.container.get(SessionAccess)
        lifecycle = await harness.container.get(SessionLifecycle)
        reset = await harness.container.get(PasswordReset)
        invitation = (
            await reset.create(admin.id, member.id, member.version)
            if action == "reset"
            else None
        )
        entered, release, attempted = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def hold(actor_id: UUID) -> None:
            assert actor_id == member.id
            entered.set()
            await release.wait()

        async def change() -> None:
            attempted.set()
            if action == "logout":
                await lifecycle.logout(grant.token, grant.csrf_token)
            elif action == "rotate":
                await lifecycle.rotate(grant.token, grant.csrf_token)
            elif action == "block":
                await users.set_blocked(
                    admin.id, member.id, member.version, blocked=True
                )
            elif action == "reset":
                assert invitation is not None
                password = password_value() + " changed"
                await reset.accept(invitation.token, password, password, "Reader.User")
            else:
                await login.login(
                    "reader@example.com",
                    password_value(),
                    "replacement",
                    previous_token=grant.token,
                )

        reading = asyncio.create_task(
            access.execute_actor(grant.token, hold, read=True)
        )
        changing: asyncio.Task[None] | None = None
        try:
            await asyncio.wait_for(entered.wait(), 2)
            changing = asyncio.create_task(change())
            await attempted.wait()
            done, _ = await asyncio.wait((changing,), timeout=0.1)
            assert not done
        finally:
            release.set()
            await reading
            if changing is not None:
                await changing
        with pytest.raises(AuthenticationRequiredError):
            await access.execute_actor(grant.token, hold, read=True)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("read", [False, True])
def test_actor_heartbeat_order_rollback_and_session_only_write_lock(
    *, read: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        grant = await (await harness.container.get(LoginService)).login(
            "admin@example.com", password_value(), "test"
        )
        access = await harness.container.get(SessionAccess)
        sessions = await harness.container.get(ISessionRepository)
        uow = await harness.container.get(IUnitOfWork)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        async with harness.database.engine.begin() as connection:
            await connection.execute(text(_STALE_HEARTBEAT))
        digest = token_digest(grant.token)
        before = await uow.execute(
            lambda: sessions.get_by_token(digest, lock=False), read=True
        )
        assert before is not None

        async def callback(actor_id: UUID) -> None:
            stored = await sessions.get_by_token(digest, lock=False)
            assert stored is not None
            assert (stored.last_seen_at == before.last_seen_at) is read
            assert raw.session.in_transaction()
            async with harness.database.engine.begin() as connection:
                # Mutation authenticates under IAM but locks only auth_session.
                await connection.execute(
                    text(
                        'SELECT record_id FROM "record_User" '
                        "WHERE record_id = :id FOR UPDATE NOWAIT"
                    ),
                    {"id": actor_id},
                )

        _, statements = await sql_sample(
            harness,
            lambda: access.execute_actor(
                grant.token,
                callback,
                csrf_token=grant.csrf_token,
                mutation=not read,
                read=read,
            ),
        )
        auth_sql = next(sql for sql in statements if "FROM auth_session JOIN" in sql)
        assert ("FOR UPDATE OF auth_session" in auth_sql) is (not read)
        after = await uow.execute(
            lambda: sessions.get_by_token(digest, lock=False), read=True
        )
        assert after is not None
        assert after.last_seen_at > before.last_seen_at
        assert after.absolute_expires_at == before.absolute_expires_at
        async with harness.database.engine.begin() as connection:
            await connection.execute(text(_STALE_HEARTBEAT))
        rollback_before = await uow.execute(
            lambda: sessions.get_by_token(digest, lock=False), read=True
        )
        assert rollback_before is not None

        async def rollback(_actor_id: UUID) -> None:
            await raw.session.execute(
                text(
                    "UPDATE auth_session SET idle_expires_at = "
                    "idle_expires_at - INTERVAL '1 minute'"
                )
            )
            message = "callback rollback proof"
            raise RuntimeError(message)

        with pytest.raises(RuntimeError, match="callback rollback proof"):
            await access.execute_actor(
                grant.token,
                rollback,
                csrf_token=grant.csrf_token,
                mutation=not read,
                read=read,
            )
        rollback_after = await uow.execute(
            lambda: sessions.get_by_token(digest, lock=False), read=True
        )
        assert rollback_after == rollback_before

    run_identity_scenario(scenario)


def test_actor_boundary_keeps_http_access_revocation_and_full_profile() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "create", "all"),
        )
        await assign_test_role(harness, case)
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.member_headers,
            json={
                "modelRevision": case.model_revision,
                "values": {"name": "Actor boundary"},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        record_id = str(created.json()["id"])
        card = f"/api/records/{BUSINESS}/{record_id}"
        assert (
            await client.get(card, headers=case.member_headers)
        ).status_code == HTTPStatus.OK
        assert (
            await client.post(
                f"/api/records/{BUSINESS}/query", headers=case.member_headers, json={}
            )
        ).status_code == HTTPStatus.OK
        profile = await client.get("/api/auth/me", headers=case.member_headers)
        assert profile.status_code == HTTPStatus.OK
        assert profile.json()["values"]["displayName"] == "Member"
        token = case.member_headers["Cookie"].split("=", 1)[1]
        lifecycle = await harness.container.get(SessionLifecycle)
        full = await lifecycle.me(token)
        described = await lifecycle.describe(token)
        assert isinstance(full, RecordResult)
        assert described.context.user == full
        await assign_test_role(harness, case, enabled=False)
        assert (
            await client.get(card, headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.get("/api/auth/me", headers=case.member_headers)
        ).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


def corrupt_auth_case(
    grant: SessionGrant, failure: str
) -> tuple[SessionAuthenticationState, RecordResult]:
    raw = SessionAuthenticationState(
        session=grant.context.session,
        user_deleted_at=None,
        user_blocked_at=None,
        user_credential_version=False,
        blocked_at_present=True,
    )
    values = dict(grant.context.user.values)
    values["credentialVersion"] = False
    if failure == "missing_block":
        raw = replace(raw, blocked_at_present=False)
        values.pop("blockedAt")
    elif failure == "bad_block":
        raw = replace(raw, user_blocked_at="invalid")
        values["blockedAt"] = "invalid"
    elif failure == "blocked":
        raw = replace(raw, user_blocked_at=grant.context.session.created_at)
        values["blockedAt"] = grant.context.session.created_at
    elif failure == "deleted":
        raw = replace(raw, user_deleted_at=grant.context.session.created_at)
    elif failure == "expired":
        raw = replace(
            raw,
            session=replace(
                raw.session,
                idle_expires_at=raw.session.created_at - timedelta(seconds=1),
            ),
        )
    elif failure == "revoked":
        raw = replace(
            raw, session=replace(raw.session, revoked_at=raw.session.created_at)
        )
    user = replace(grant.context.user, values=values, deleted_at=raw.user_deleted_at)
    return raw, user


@pytest.mark.parametrize(
    "failure",
    [
        "missing_block",
        "bad_block",
        "bad_credential",
        "blocked",
        "deleted",
        "expired",
        "revoked",
    ],
)
def test_raw_auth_keeps_full_helper_corrupt_data_short_circuit(failure: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        grant = await (await harness.container.get(LoginService)).login(
            "admin@example.com", password_value(), "test"
        )
        access = await harness.container.get(SessionAccess)
        raw, user = corrupt_auth_case(grant, failure)

        async def state(
            _self: SessionRepository, _digest: bytes, *, lock: bool = True
        ) -> SessionAuthenticationState:
            assert not lock
            return raw

        async def session(
            _self: SessionRepository, _digest: bytes, *, lock: bool = True
        ) -> StoredSession:
            assert not lock
            return raw.session

        async def account(_self: RecordAccounts, _id: UUID) -> RecordResult:
            return user

        async def rejected(_context: object) -> None:
            pytest.fail("Invalid authentication cannot invoke the callback")

        error = (
            IdentitySchemaError
            if failure in {"missing_block", "bad_block", "bad_credential"}
            else AuthenticationRequiredError
        )
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(SessionRepository, "get_authentication_state_by_token", state)
            patch.setattr(SessionRepository, "get_by_token", session)
            patch.setattr(RecordAccounts, "get", account)
            with pytest.raises(error) as original:
                await access.execute(grant.token, rejected, read=True)
            with pytest.raises(error) as narrow:
                await access.execute_actor(grant.token, rejected, read=True)
            assert str(original.value) == str(narrow.value)

    run_identity_scenario(scenario)
