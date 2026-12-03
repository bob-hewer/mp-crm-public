"""Read concurrency retains the existing committed session/account fences."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import timedelta
from typing import TYPE_CHECKING, Literal

import pytest
from sqlalchemy import text

from mp_crm.core.auth.errors import AuthenticationRequiredError
from mp_crm.core.auth.i_session_repository import ISessionRepository
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.auth.session_lifecycle import SessionLifecycle
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.password_reset import PasswordReset
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.records.operation_scope import record_operation
from mp_crm.security.auth_tokens import token_digest
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    from mp_crm.core.auth.models import AuthenticatedSession
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def _read_roots(*, snapshot: bool) -> frozenset[str] | None:
    return frozenset({"CollectionProbe"}) if snapshot else None


@pytest.mark.parametrize("idle", [False, True])
@pytest.mark.parametrize("snapshot", [False, True])
def test_read_callbacks_of_one_session_do_not_serialize(
    *, idle: bool, snapshot: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        login = await harness.container.get(LoginService)
        grant = await login.login("admin@example.com", password_value(), "test")
        if idle:
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    text(
                        "UPDATE auth_session SET last_seen_at = "
                        "last_seen_at - INTERVAL '2 minutes' WHERE id = :id"
                    ),
                    {"id": grant.context.session.id},
                )
        access = await harness.container.get(SessionAccess)
        entered: asyncio.Queue[None] = asyncio.Queue()
        release = asyncio.Event()

        async def hold(context: AuthenticatedSession) -> None:
            assert context.user.id == grant.context.user.id
            entered.put_nowait(None)
            await release.wait()

        with record_operation(_read_roots(snapshot=snapshot)):
            tasks = [
                asyncio.create_task(access.execute(grant.token, hold, read=True))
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
@pytest.mark.parametrize("snapshot", [False, True])
def test_session_changes_wait_for_read_and_reject_the_old_token(
    action: Literal["logout", "rotate", "block", "reset", "replace"],
    *,
    snapshot: bool,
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

        async def hold(context: AuthenticatedSession) -> None:
            assert context.user.id == member.id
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

        with record_operation(_read_roots(snapshot=snapshot)):
            reading = asyncio.create_task(access.execute(grant.token, hold, read=True))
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

        async def accept(_context: AuthenticatedSession) -> None:
            pytest.fail("A committed session change must fence the old token")

        with pytest.raises(AuthenticationRequiredError):
            await access.execute(grant.token, accept, read=True)

    run_identity_scenario(scenario)


def test_delayed_touch_never_shortens_deadlines_or_extends_absolute_expiry() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        login = await harness.container.get(LoginService)
        grant = await login.login("admin@example.com", password_value(), "test")
        sessions = await harness.container.get(ISessionRepository)
        uow = await harness.container.get(IUnitOfWork)
        base = grant.context.session
        older = replace(
            base,
            last_seen_at=base.last_seen_at + timedelta(seconds=30),
            idle_expires_at=base.idle_expires_at + timedelta(seconds=30),
        )
        newer = replace(
            base,
            last_seen_at=base.last_seen_at + timedelta(seconds=60),
            idle_expires_at=base.idle_expires_at + timedelta(seconds=60),
        )
        entered, release = asyncio.Event(), asyncio.Event()

        async def delayed() -> None:
            entered.set()
            await release.wait()
            await sessions.touch(older)

        delayed_task = asyncio.create_task(uow.execute(delayed, read=True))
        try:
            await entered.wait()
            await uow.execute(lambda: sessions.touch(newer), read=True)
        finally:
            release.set()
            await delayed_task
        stored = await uow.execute(
            lambda: sessions.get_by_token(token_digest(grant.token)), read=True
        )
        assert stored is not None
        assert stored.last_seen_at == newer.last_seen_at
        assert stored.idle_expires_at == newer.idle_expires_at
        assert stored.absolute_expires_at == base.absolute_expires_at

        oversized = replace(
            newer, idle_expires_at=base.absolute_expires_at + timedelta(days=1)
        )
        await uow.execute(lambda: sessions.touch(oversized), read=True)
        capped = await uow.execute(
            lambda: sessions.get_by_token(token_digest(grant.token)), read=True
        )
        assert capped is not None
        assert capped.expires_at == base.absolute_expires_at

    run_identity_scenario(scenario)
