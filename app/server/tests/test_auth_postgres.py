"""End-to-end auth transport and PostgreSQL acceptance on isolated test schemas."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING

import httpx
import pytest
from sqlalchemy import func, select, text, update

from mp_crm.api.auth_schemas import RecordResponse
from mp_crm.bootstrap import create_app
from mp_crm.core.auth.errors import LoginRateLimitedError
from mp_crm.core.auth.i_clock import IClock
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.auth.session_lifecycle import SessionLifecycle
from mp_crm.core.identity.errors import IdentityConflictError
from mp_crm.core.identity.initial_setup import InitialSetup
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.orm.auth.session_repository import SessionRepository
from mp_crm.orm.auth.tables import authentication_tables
from mp_crm.orm.identity.initial_setup import install_initial_setup
from mp_crm.records.registry import Registry
from mp_crm.records.storage import record_table
from mp_crm.security.utc_clock import UtcClock
from tests.test_identity_postgres import password_value, run_identity_scenario

ACCOUNT_FAILURE_BUDGET = 5
REJECTED_EXCESS_ATTEMPTS = 2
TOKEN_HASH_BYTES = 32
MAX_CSRF_TOKENS = 32


if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from typing import Literal
    from uuid import UUID

    from mp_crm.orm.auth.tables import AuthenticationTables
    from tests.test_identity_postgres import IdentityHarness


pytestmark = pytest.mark.integration
ORIGIN = "http://127.0.0.1:3201"
COOKIE = "mp_crm_python_session"


def run_http_scenario(
    scenario: Callable[[httpx.AsyncClient, IdentityHarness], Awaitable[None]],
    *,
    timeout: float = 30,
    fresh_install: bool = False,
) -> None:
    async def execute(harness: IdentityHarness) -> None:
        app = create_app(harness.settings)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            ) as client,
        ):
            await scenario(client, harness)

    run_identity_scenario(
        execute, timeout=timeout, baseline="http", fresh_install=fresh_install
    )


async def login_client(
    client: httpx.AsyncClient,
    email: str = "admin@example.com",
    password: str | None = None,
) -> tuple[str, RecordResponse]:
    result = await client.post(
        "/api/auth/login",
        json={"email": email, "password": password or password_value()},
    )
    assert result.status_code == HTTPStatus.OK, result.text
    payload = result.json()
    return str(payload["csrfToken"]), RecordResponse.model_validate(payload["user"])


async def create_test_user(client: httpx.AsyncClient, csrf: str) -> RecordResponse:
    response = await client.post(
        "/api/iam/users",
        headers={"X-CSRF-Token": csrf},
        json={
            "email": "member@example.com",
            "displayName": "Member",
            "password": password_value(),
        },
    )
    assert response.status_code == HTTPStatus.CREATED, response.text
    return RecordResponse.model_validate(response.json())


async def _tables(harness: IdentityHarness) -> AuthenticationTables:
    async with harness.database.engine.connect() as connection:
        registry = await harness.container.get(Registry)
        definition = await registry.get(connection, "User")
        return authentication_tables(record_table(definition))


def test_anonymous_session_and_protected_users() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        response = await client.get("/api/auth/session")
        assert response.status_code == HTTPStatus.OK
        assert response.json() == {"authenticated": False}
        assert response.headers["cache-control"] == "no-store"
        assert (await client.get("/api/auth/me")).status_code == HTTPStatus.UNAUTHORIZED
        assert (
            await client.get("/api/iam/users")
        ).status_code == HTTPStatus.UNAUTHORIZED
        assert (await client.get("/api/health/live")).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


def test_initial_setup_claims_exactly_one_administrator() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with harness.database.engine.begin() as connection:
            await install_initial_setup(connection, fresh=True)
        await harness.install_runtime()
        await (await harness.container.get(VirtualIdentities)).ensure_system()
        setup = await harness.container.get(InitialSetup)
        app = create_app(harness.settings)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
            ) as client,
        ):
            pending = await client.get("/api/auth/setup")
            assert pending.json() == {"pending": True}
            assert pending.headers["cache-control"] == "no-store"

            async def submit(email: str) -> httpx.Response:
                return await client.post(
                    "/api/auth/setup",
                    json={
                        "email": email,
                        "displayName": "First administrator",
                        "password": password_value(),
                    },
                )

            assert (
                await submit("invalid email")
            ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
            assert (await client.get("/api/auth/setup")).json() == {"pending": True}

            emails = ("first@example.com", "second@example.com")
            responses = await asyncio.gather(*(submit(email) for email in emails))
            statuses = [response.status_code for response in responses]
            assert sorted(statuses) == [HTTPStatus.NO_CONTENT, HTTPStatus.CONFLICT]
            assert (await client.get("/api/auth/setup")).json() == {"pending": False}
            assert await harness.counts() == (2, 1)
            _, administrator = await login_client(
                client, emails[statuses.index(HTTPStatus.NO_CONTENT)]
            )
            assert administrator.values["isSystemAdministrator"] is True

        async with harness.database.engine.begin() as connection:
            registry = await harness.container.get(Registry)
            users = record_table(await registry.get(connection, "User"))
            await connection.execute(
                update(users)
                .where(users.c.accountType == "human")
                .values(isSystemAdministrator=False)
            )
            await install_initial_setup(connection, fresh=True)
        assert not await setup.pending()
        with pytest.raises(IdentityConflictError):
            await setup.claim(
                email="other@example.com",
                display_name="Other administrator",
                password=password_value(),
            )

    run_identity_scenario(scenario)


def test_initial_setup_closed_for_adoption_or_existing_human_account() -> None:
    async def adopted(harness: IdentityHarness) -> None:
        assert await harness.counts() == (0, 0)
        setup = await harness.container.get(InitialSetup)
        assert not await setup.pending()
        async with harness.database.engine.begin() as connection:
            await install_initial_setup(connection, fresh=False)
            await connection.execute(
                text("""
                ALTER TABLE mp_initial_setup
                    ADD COLUMN code_digest bytea,
                    ADD COLUMN expires_at timestamptz
            """)
            )
            await install_initial_setup(connection, fresh=True)
            columns = await connection.scalars(
                text("""
                SELECT column_name FROM information_schema.columns
                WHERE table_schema = current_schema()
                  AND table_name = 'mp_initial_setup'
                ORDER BY column_name
            """)
            )
            assert columns.all() == ["pending", "singleton"]
        assert not await setup.pending()
        with pytest.raises(IdentityConflictError):
            await setup.claim(
                email="other@example.com",
                display_name="Other administrator",
                password=password_value(),
            )

    async def existing_account(harness: IdentityHarness) -> None:
        async with harness.database.engine.begin() as connection:
            await install_initial_setup(connection, fresh=True)
        assert await (await harness.container.get(InitialSetup)).pending()
        administrator = await harness.bootstrap()
        async with harness.database.engine.begin() as connection:
            registry = await harness.container.get(Registry)
            users = record_table(await registry.get(connection, "User"))
            await connection.execute(
                update(users)
                .where(users.c.record_id == administrator.id)
                .values(isSystemAdministrator=False)
            )
        setup = await harness.container.get(InitialSetup)
        assert not await setup.pending()
        with pytest.raises(IdentityConflictError):
            await setup.claim(
                email="other@example.com",
                display_name="Other administrator",
                password=password_value(),
            )
        assert await harness.counts() == (1, 1)

    run_identity_scenario(adopted)
    run_identity_scenario(existing_account)


def test_login_cookie_hash_storage_and_session_resume() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        response = await client.post(
            "/api/auth/login",
            json={"email": " ADMIN@example.com ", "password": password_value()},
        )
        assert response.status_code == HTTPStatus.OK, response.text
        cookie = response.headers["set-cookie"].lower()
        assert "httponly" in cookie
        assert "samesite=lax" in cookie
        assert "path=/api" in cookie
        token = client.cookies.get(COOKIE)
        assert token
        assert token not in response.text
        assert "password" not in response.text.lower()
        assert response.json()["user"]["objectKey"] == "User"
        resumed = await client.get("/api/auth/session")
        assert resumed.status_code == HTTPStatus.OK
        assert resumed.json()["authenticated"] is True
        assert resumed.json()["csrfToken"] != response.json()["csrfToken"]
        tables = await _tables(harness)
        async with harness.database.engine.connect() as connection:
            digest = (
                await connection.execute(select(tables.sessions.c.token_hash))
            ).scalar_one()
            assert len(digest) == TOKEN_HASH_BYTES
            assert bytes(digest) != token.encode()
        # A newly issued CSRF token must not invalidate another open tab.
        for csrf in (response.json()["csrfToken"], resumed.json()["csrfToken"]):
            result = await client.patch(
                f"/api/iam/users/{response.json()['user']['id']}",
                headers={"X-CSRF-Token": csrf},
                json={
                    "expectedVersion": response.json()["user"]["version"],
                    "values": {},
                },
            )
            assert result.status_code == HTTPStatus.OK, result.text

    run_http_scenario(scenario)


def test_csrf_and_origin_fail_closed_without_mutating_users() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        body = {
            "email": "member@example.com",
            "displayName": "Member",
            "password": password_value(),
        }
        for headers in (
            {},
            {"X-CSRF-Token": "bad"},
            {"X-CSRF-Token": csrf, "Origin": "https://evil.example"},
        ):
            assert (
                await client.post("/api/iam/users", json=body, headers=headers)
            ).status_code == HTTPStatus.FORBIDDEN
        del client.headers["Origin"]
        try:
            result = await client.post(
                "/api/auth/login",
                json={"email": "admin@example.com", "password": password_value()},
            )
            assert result.status_code == HTTPStatus.FORBIDDEN
        finally:
            client.headers["Origin"] = ORIGIN
        assert await harness.counts() == (1, 1)

    run_http_scenario(scenario)


def test_user_http_create_profile_edit_versions_and_denied_admin_flags() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        user = await create_test_user(client, csrf)
        assert user.values["isSystemAdministrator"] is False
        path = f"/api/iam/users/{user.id}"
        result = await client.patch(
            path,
            headers={"X-CSRF-Token": csrf},
            json={
                "expectedVersion": user.version,
                "values": {"displayName": "Updated"},
            },
        )
        assert result.status_code == HTTPStatus.OK, result.text
        assert result.json()["values"]["displayName"] == "Updated"
        assert result.json()["version"] == user.version + 1
        stale = await client.patch(
            path,
            headers={"X-CSRF-Token": csrf},
            json={"expectedVersion": user.version, "values": {"displayName": "Lost"}},
        )
        assert stale.status_code == HTTPStatus.CONFLICT
        forbidden = await client.patch(
            path,
            headers={"X-CSRF-Token": csrf},
            json={
                "expectedVersion": result.json()["version"],
                "values": {"isSystemAdministrator": True},
            },
        )
        assert forbidden.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        assert (await client.get(path)).json()["values"][
            "isSystemAdministrator"
        ] is False

    run_http_scenario(scenario)


def test_non_admin_can_read_own_session_not_manage_users() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        user = await create_test_user(client, csrf)
        member_csrf, _ = await login_client(client, "member@example.com")
        assert (await client.get("/api/auth/me")).json()["id"] == user.id
        assert (await client.get("/api/iam/users")).status_code == HTTPStatus.FORBIDDEN
        result = await client.post(
            "/api/iam/users",
            headers={"X-CSRF-Token": member_csrf},
            json={
                "email": "forbidden@example.com",
                "displayName": "Forbidden",
                "password": password_value(),
            },
        )
        assert result.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_rotate_and_logout_invalidate_old_tokens() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        old = client.cookies.get(COOKIE)
        rotated = await client.post("/api/auth/rotate", headers={"X-CSRF-Token": csrf})
        assert rotated.status_code == HTTPStatus.OK, rotated.text
        assert client.cookies.get(COOKIE) != old
        result = await client.get("/api/auth/me", headers={"Cookie": f"{COOKIE}={old}"})
        assert result.status_code == HTTPStatus.UNAUTHORIZED
        assert (
            await client.post("/api/auth/logout", headers={"X-CSRF-Token": csrf})
        ).status_code == HTTPStatus.FORBIDDEN
        token = client.cookies.get(COOKIE)
        result = await client.post(
            "/api/auth/logout", headers={"X-CSRF-Token": rotated.json()["csrfToken"]}
        )
        assert result.status_code == HTTPStatus.NO_CONTENT
        assert "max-age=0" in result.headers["set-cookie"].lower()
        result = await client.get(
            "/api/auth/me", headers={"Cookie": f"{COOKIE}={token}"}
        )
        assert result.status_code == HTTPStatus.UNAUTHORIZED
        assert (
            await client.post("/api/auth/logout")
        ).status_code == HTTPStatus.NO_CONTENT

    run_http_scenario(scenario)


class DeliberateAuthWriteError(RuntimeError):
    """Test-only failure after the replacement CSRF row has been written."""


def test_failed_rotation_restores_token_csrf_and_expiry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_add_csrf = SessionRepository.add_csrf

    async def fail_after_csrf(
        repository: SessionRepository, session_id: UUID, digest: bytes, now: datetime
    ) -> None:
        await original_add_csrf(repository, session_id, digest, now)
        raise DeliberateAuthWriteError

    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        token = client.cookies.get(COOKIE)
        assert token is not None
        tables = await _tables(harness)
        async with harness.database.engine.connect() as connection:
            before = (await connection.execute(select(tables.sessions))).one()
            before_csrf = (await connection.execute(select(tables.csrf))).all()
        lifecycle = await harness.container.get(SessionLifecycle)
        with monkeypatch.context() as patch:
            patch.setattr(SessionRepository, "add_csrf", fail_after_csrf)
            with pytest.raises(DeliberateAuthWriteError):
                await lifecycle.rotate(token, csrf)
        async with harness.database.engine.connect() as connection:
            assert (await connection.execute(select(tables.sessions))).one() == before
            assert (await connection.execute(select(tables.csrf))).all() == before_csrf
        assert (await client.get("/api/auth/me")).status_code == HTTPStatus.OK
        assert (
            await client.post("/api/auth/logout", headers={"X-CSRF-Token": csrf})
        ).status_code == HTTPStatus.NO_CONTENT

    run_http_scenario(scenario)


def test_concurrent_rotation_has_one_winner_and_preserves_absolute_expiry() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        old = client.cookies.get(COOKIE)
        assert old is not None
        tables = await _tables(harness)
        async with harness.database.engine.connect() as connection:
            deadline = await connection.scalar(
                select(tables.sessions.c.absolute_expires_at)
            )

        # Explicit Cookie headers ensure both attempts present the same old token,
        # regardless of the shared test client's cookie updates after the winner.
        async def rotate() -> httpx.Response:
            return await client.post(
                "/api/auth/rotate",
                headers={"Cookie": f"{COOKIE}={old}", "X-CSRF-Token": csrf},
            )

        responses = await asyncio.gather(rotate(), rotate())
        assert sorted(response.status_code for response in responses) == [
            HTTPStatus.OK,
            HTTPStatus.UNAUTHORIZED,
        ]
        winner = next(
            response for response in responses if response.status_code == HTTPStatus.OK
        )
        token = winner.cookies.get(COOKIE)
        assert token is not None
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(select(tables.sessions.c.absolute_expires_at))
                == deadline
            )
        assert (
            await client.get("/api/auth/me", headers={"Cookie": f"{COOKIE}={old}"})
        ).status_code == HTTPStatus.UNAUTHORIZED
        assert (
            await client.get("/api/auth/me", headers={"Cookie": f"{COOKIE}={token}"})
        ).status_code == HTTPStatus.OK
        assert (
            await client.post(
                "/api/auth/logout",
                headers={
                    "Cookie": f"{COOKIE}={token}",
                    "X-CSRF-Token": winner.json()["csrfToken"],
                },
            )
        ).status_code == HTTPStatus.NO_CONTENT

    run_http_scenario(scenario)


def test_block_unblock_and_password_reset_fence_existing_sessions() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        user = await create_test_user(client, csrf)
        login = await harness.container.get(LoginService)
        grant = await login.login(
            "member@example.com", password_value(), "second-device"
        )
        member_headers = {"Cookie": f"{COOKIE}={grant.token}"}
        path = f"/api/iam/users/{user.id}"
        result = await client.put(
            path + "/blocked",
            headers={"X-CSRF-Token": csrf},
            json={"expectedVersion": user.version, "blocked": True},
        )
        assert result.status_code == HTTPStatus.OK, result.text
        assert (
            await client.get("/api/auth/me", headers=member_headers)
        ).status_code == HTTPStatus.UNAUTHORIZED
        result = await client.put(
            path + "/blocked",
            headers={"X-CSRF-Token": csrf},
            json={"expectedVersion": result.json()["version"], "blocked": False},
        )
        assert result.status_code == HTTPStatus.OK, result.text
        assert (
            await client.get("/api/auth/me", headers=member_headers)
        ).status_code == HTTPStatus.UNAUTHORIZED
        grant = await login.login(
            "member@example.com", password_value(), "second-device"
        )
        reset = await client.post(
            path + "/password-reset",
            headers={"X-CSRF-Token": csrf},
            json={
                "expectedVersion": result.json()["version"],
            },
        )
        assert reset.status_code == HTTPStatus.CREATED, reset.text
        token = reset.json()["url"].split("#token=", 1)[1]
        accepted = await client.post(
            "/api/auth/password-resets/accept",
            json={
                "token": token,
                "password": password_value() + " updated",
                "passwordConfirmation": password_value() + " updated",
                "username": "Recovered.User",
            },
        )
        assert accepted.status_code == HTTPStatus.NO_CONTENT, accepted.text
        assert (
            await client.get(
                "/api/auth/me", headers={"Cookie": f"{COOKIE}={grant.token}"}
            )
        ).status_code == HTTPStatus.UNAUTHORIZED

    run_http_scenario(scenario)


def test_idle_and_absolute_expiry_are_checked_against_database() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        await login_client(client)
        tables = await _tables(harness)
        clock = await harness.container.get(IClock)
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(tables.sessions).values(
                    idle_expires_at=clock.now() - timedelta(seconds=1)
                )
            )
        assert (await client.get("/api/auth/me")).status_code == HTTPStatus.UNAUTHORIZED
        await login_client(client)
        async with harness.database.engine.begin() as connection:
            past = clock.now() - timedelta(seconds=1)
            await connection.execute(
                update(tables.sessions).values(
                    idle_expires_at=past, absolute_expires_at=past
                )
            )
        assert (await client.get("/api/auth/session")).json() == {
            "authenticated": False
        }

    run_http_scenario(scenario)


@pytest.mark.parametrize("expiry", ["idle", "absolute"])
@pytest.mark.parametrize("offset_us", [-1, 0, 1])
def test_stored_session_expiry_exact_clock_boundary(
    monkeypatch: pytest.MonkeyPatch,
    expiry: Literal["idle", "absolute"],
    offset_us: int,
) -> None:
    now = datetime.now(UTC)

    def frozen_now(_self: UtcClock) -> datetime:
        return now

    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        await login_client(client)
        tables = await _tables(harness)
        clock = await harness.container.get(IClock)
        assert clock.now() == now
        deadline = clock.now() + timedelta(microseconds=offset_us)
        values: dict[str, datetime] = {"idle_expires_at": deadline}
        if expiry == "absolute":
            # Stored idle deadlines cannot exceed their absolute cap.
            values["absolute_expires_at"] = deadline
        async with harness.database.engine.begin() as connection:
            await connection.execute(update(tables.sessions).values(**values))
        response = await client.get("/api/auth/me")
        assert response.status_code == (
            HTTPStatus.OK if offset_us > 0 else HTTPStatus.UNAUTHORIZED
        )
        resumed = await client.get("/api/auth/session")
        assert resumed.status_code == HTTPStatus.OK, resumed.text
        assert resumed.json()["authenticated"] is (offset_us > 0)

    with monkeypatch.context() as patch:
        patch.setattr(UtcClock, "now", frozen_now)
        run_http_scenario(scenario)


def test_bad_password_reservations_persist_and_throttle_survives_new_service() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        for _ in range(5):
            response = await client.post(
                "/api/auth/login",
                json={"email": "admin@example.com", "password": "incorrect"},
            )
            assert response.status_code == HTTPStatus.UNAUTHORIZED
            assert response.json()["error"]["code"] == "AUTHENTICATION_FAILED"
        response = await client.post(
            "/api/auth/login",
            json={"email": "admin@example.com", "password": password_value()},
        )
        assert response.status_code == HTTPStatus.TOO_MANY_REQUESTS
        assert int(response.headers["retry-after"]) > 0
        # A second service/container reads the same durable throttle table.
        with pytest.raises(LoginRateLimitedError):
            await (await harness.container.get(LoginService)).login(
                "admin@example.com", password_value(), "different-address"
            )
        tables = await _tables(harness)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count()).select_from(tables.sessions)
                )
                == 0
            )

    run_http_scenario(scenario)


def test_csrf_storage_is_bounded_and_current_token_is_usable() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        original, _ = await login_client(client)
        description: httpx.Response | None = None
        for _ in range(35):
            description = await client.get("/api/auth/session")
            assert description.status_code == HTTPStatus.OK
        tables = await _tables(harness)
        async with harness.database.engine.connect() as connection:
            count = await connection.scalar(
                select(func.count()).select_from(tables.csrf)
            )
            assert count == MAX_CSRF_TOKENS
        assert description is not None
        rejected = await client.post(
            "/api/auth/logout", headers={"X-CSRF-Token": original}
        )
        assert rejected.status_code == HTTPStatus.FORBIDDEN
        assert rejected.json()["error"]["code"] == "CSRF_TOKEN_REJECTED"
        # Rejection precedes logout: the cookie still describes the same actor.
        recovered = await client.get("/api/auth/session")
        assert recovered.json()["authenticated"] is True
        assert (
            await client.post(
                "/api/auth/logout",
                headers={"X-CSRF-Token": recovered.json()["csrfToken"]},
            )
        ).status_code == HTTPStatus.NO_CONTENT

    run_http_scenario(scenario)


def test_validation_does_not_echo_password_and_body_limit_is_enforced() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        secret = password_value()
        result = await client.post(
            "/api/auth/login",
            json={
                "email": "admin@example.com",
                "password": secret,
                "actorId": "forged",
            },
        )
        assert result.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        assert secret not in result.text
        assert "forged" not in result.text
        error = result.json()["error"]
        assert set(error) == {
            "code",
            "message",
            "correlationId",
            "humanCode",
            "title",
            "description",
            "severity",
            "details",
        }
        assert error["message"] == "Unexpected field"
        assert "actorId" not in result.text
        assert error["details"] == {
            "validationReasons": ["Unexpected field"],
            "validationMessages": [
                {
                    "key": "apiValidationUnexpectedField",
                    "values": [],
                    "row": None,
                    "field": None,
                }
            ],
        }
        result = await client.post(
            "/api/auth/login",
            content=b"x" * 65_537,
            headers={"Content-Type": "application/json"},
        )
        assert result.status_code == HTTPStatus.CONTENT_TOO_LARGE

    run_http_scenario(scenario)


def test_concurrent_password_failures_cannot_bypass_account_budget() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        async def attempt() -> int:
            response = await client.post(
                "/api/auth/login",
                json={"email": "admin@example.com", "password": "incorrect"},
            )
            return response.status_code

        results = await asyncio.gather(*(attempt() for _ in range(7)))
        assert results.count(401) == ACCOUNT_FAILURE_BUDGET
        assert results.count(429) == REJECTED_EXCESS_ATTEMPTS

    run_http_scenario(scenario)


def test_blocked_address_does_not_create_new_account_buckets() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        for index in range(20):
            response = await client.post(
                "/api/auth/login",
                json={"email": f"unknown{index}@example.com", "password": "incorrect"},
            )
            assert response.status_code == HTTPStatus.UNAUTHORIZED
        tables = await _tables(harness)
        async with harness.database.engine.connect() as connection:
            before = await connection.scalar(
                select(func.count()).select_from(tables.throttle)
            )
        for index in range(20, 30):
            response = await client.post(
                "/api/auth/login",
                json={"email": f"unknown{index}@example.com", "password": "incorrect"},
            )
            assert response.status_code == HTTPStatus.TOO_MANY_REQUESTS
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count()).select_from(tables.throttle)
                )
                == before
            )
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(tables.throttle)
                .where(tables.throttle.c.attempt_count == 1)
                .values(updated_at=datetime.now(UTC) - timedelta(days=1))
            )
        response = await client.post(
            "/api/auth/login",
            json={"email": "later@example.com", "password": "incorrect"},
        )
        assert response.status_code == HTTPStatus.TOO_MANY_REQUESTS
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count()).select_from(tables.throttle)
                )
                == 1
            )

    run_http_scenario(scenario)
