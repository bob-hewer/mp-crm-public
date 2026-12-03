"""Recovery purpose, transaction and session invalidation on disposable PostgreSQL."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import UUID

import pytest
from sqlalchemy import update

from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.auth.invitation_repository import InvitationRepository
from tests.test_auth_postgres import (
    COOKIE,
    create_test_user,
    login_client,
    run_http_scenario,
)
from tests.test_identity_postgres import password_value
from tests.test_invitation_postgres import invite_token, tables

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_recovery_reissues_link_confirms_password_and_revokes_remembered_session() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        user = await create_test_user(client, csrf)
        login = await harness.container.get(LoginService)
        grant = await login.login(
            "member@example.com", password_value(), "other-device", remember_me=True
        )
        path = f"/api/iam/users/{user.id}/password-reset"
        first = await client.post(
            path, headers={"X-CSRF-Token": csrf}, json={"expectedVersion": user.version}
        )
        second = await client.post(
            path, headers={"X-CSRF-Token": csrf}, json={"expectedVersion": user.version}
        )
        assert first.status_code == second.status_code == HTTPStatus.CREATED
        old, token = (
            invite_token(first.json()["url"]),
            invite_token(second.json()["url"]),
        )
        assert old != token
        assert (
            await client.post("/api/auth/password-resets/preview", json={"token": old})
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        preview = await client.post(
            "/api/auth/password-resets/preview", json={"token": token}
        )
        assert preview.status_code == HTTPStatus.OK, preview.text
        assert set(preview.json()) == {"expiresAt", "metadata", "user"}
        assert preview.json()["user"]["values"]["username"] is None
        assert (
            await client.post("/api/auth/invitations/preview", json={"token": token})
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        changed = password_value() + " changed"
        body = {
            "token": token,
            "password": changed,
            "passwordConfirmation": changed,
            "username": "Recovered.User",
        }
        mismatch = await client.post(
            "/api/auth/password-resets/accept",
            json={**body, "passwordConfirmation": changed + "x"},
        )
        assert mismatch.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert changed not in mismatch.text
        results = await asyncio.gather(
            *(
                client.post("/api/auth/password-resets/accept", json=body)
                for _ in range(2)
            )
        )
        assert sorted(item.status_code for item in results) == [
            HTTPStatus.NO_CONTENT,
            HTTPStatus.UNPROCESSABLE_ENTITY,
        ]
        assert (
            await client.get(
                "/api/auth/me", headers={"Cookie": f"{COOKIE}={grant.token}"}
            )
        ).status_code == HTTPStatus.UNAUTHORIZED
        assert (
            await client.post(
                "/api/auth/login",
                json={"email": "member@example.com", "password": password_value()},
            )
        ).status_code == HTTPStatus.UNAUTHORIZED
        assert (
            await client.post(
                "/api/auth/login",
                json={"email": "member@example.com", "password": changed},
            )
        ).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


@pytest.mark.parametrize("invalidated", ["expiry", "blocked", "credentials"])
def test_recovery_rejects_expiry_block_and_changed_credentials(
    invalidated: str,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        user = await create_test_user(client, csrf)
        result = await client.post(
            f"/api/iam/users/{user.id}/password-reset",
            headers={"X-CSRF-Token": csrf},
            json={"expectedVersion": user.version},
        )
        token = invite_token(result.json()["url"])
        if invalidated == "expiry":
            storage = await tables(harness)
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    update(storage.password_resets).values(
                        created_at=datetime.now(UTC) - timedelta(days=2),
                        expires_at=datetime.now(UTC) - timedelta(days=1),
                    )
                )
        elif invalidated == "blocked":
            assert (
                await client.put(
                    f"/api/iam/users/{user.id}/blocked",
                    headers={"X-CSRF-Token": csrf},
                    json={"expectedVersion": user.version, "blocked": True},
                )
            ).status_code == HTTPStatus.OK
        else:
            service = await harness.container.get(UserAdministration)
            admin = (await client.get("/api/auth/me")).json()
            await service.reset_password(
                UUID(admin["id"]),
                UUID(user.id),
                user.version,
                password=password_value() + " different",
            )
        assert (
            await client.post(
                "/api/auth/password-resets/accept",
                json={
                    "token": token,
                    "password": password_value(),
                    "passwordConfirmation": password_value(),
                    "username": "Recovered.User",
                },
            )
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY

    run_http_scenario(scenario)


def test_recovery_issuance_needs_admin_csrf_and_is_not_registration() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, admin = await login_client(client)
        user = await create_test_user(client, csrf)
        path = f"/api/iam/users/{user.id}/password-reset"
        assert (
            await client.post(path, json={"expectedVersion": user.version})
        ).status_code == HTTPStatus.FORBIDDEN
        invitation = await client.post(
            "/api/iam/invitations",
            headers={"X-CSRF-Token": csrf},
            json={"email": "pending@example.com"},
        )
        token = invite_token(invitation.json()["url"])
        assert (
            await client.post(
                "/api/auth/password-resets/preview", json={"token": token}
            )
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        pending_id = invitation.json()["user"]["id"]
        assert (
            await client.post(
                f"/api/iam/users/{pending_id}/password-reset",
                headers={"X-CSRF-Token": csrf},
                json={"expectedVersion": 1},
            )
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        csrf, _ = await login_client(client, "member@example.com")
        assert (
            await client.post(
                f"/api/iam/users/{admin.id}/password-reset",
                headers={"X-CSRF-Token": csrf},
                json={"expectedVersion": admin.version},
            )
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_recovery_rolls_back_password_version_and_token_consumption(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        user = await create_test_user(client, csrf)
        result = await client.post(
            f"/api/iam/users/{user.id}/password-reset",
            headers={"X-CSRF-Token": csrf},
            json={"expectedVersion": user.version},
        )
        token = invite_token(result.json()["url"])
        original = InvitationRepository.consume

        async def fail(
            repository: InvitationRepository,
            digest: bytes,
            now: datetime,
            *,
            purpose: str = "registration",
        ) -> None:
            assert purpose == "password_reset"
            await original(repository, digest, now, purpose="password_reset")
            message = "injected recovery failure"
            raise RuntimeError(message)

        with monkeypatch.context() as patch:
            patch.setattr(InvitationRepository, "consume", fail)
            with pytest.raises(RuntimeError, match="injected recovery"):
                await client.post(
                    "/api/auth/password-resets/accept",
                    json={
                        "token": token,
                        "password": password_value() + " changed",
                        "passwordConfirmation": password_value() + " changed",
                        "username": "Recovered.User",
                    },
                )
        assert (
            await client.post(
                "/api/auth/password-resets/preview", json={"token": token}
            )
        ).status_code == HTTPStatus.OK
        _, same = await login_client(client, "member@example.com")
        assert same.version == user.version

    run_http_scenario(scenario)
