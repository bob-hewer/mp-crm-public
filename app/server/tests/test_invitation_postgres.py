"""Invite activation, self profile and remembered sessions on disposable PostgreSQL."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

import pytest
from sqlalchemy import select, update

from mp_crm.orm.auth.invitation_repository import InvitationRepository
from mp_crm.orm.auth.schema import AuthenticationSchema
from mp_crm.orm.auth.tables import authentication_tables
from mp_crm.records.registry import Registry
from mp_crm.records.storage import record_table
from tests.test_auth_postgres import (
    COOKIE,
    create_test_user,
    login_client,
    run_http_scenario,
)
from tests.test_identity_postgres import password_value, set_legacy_email

if TYPE_CHECKING:
    import httpx

    from mp_crm.orm.auth.tables import AuthenticationTables
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def tables(harness: IdentityHarness) -> AuthenticationTables:
    async with harness.database.engine.connect() as connection:
        registry = await harness.container.get(Registry)
        user = await registry.get(connection, "User")
        return authentication_tables(record_table(user))


def invite_token(url: str) -> str:
    assert not urlsplit(url).query
    return parse_qs(urlsplit(url).fragment)["token"][0]


@pytest.mark.parametrize("prefill", [False, True])
def test_invite_prefills_readonly_email_and_activates_once(*, prefill: bool) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        result = await client.post(
            "/api/iam/invitations",
            headers={"X-CSRF-Token": csrf},
            json={
                "email": " Invited@example.com ",
                "values": {"displayName": "Prefilled"} if prefill else {},
            },
        )
        assert result.status_code == HTTPStatus.CREATED, result.text
        token = invite_token(result.json()["url"])
        assert await harness.counts() == (2, 1)
        storage = await tables(harness)
        async with harness.database.engine.connect() as connection:
            row = (
                (await connection.execute(select(storage.invitations))).mappings().one()
            )
            assert row["expires_at"] - row["created_at"] == timedelta(days=1)
            assert bytes(row["token_hash"]) != token.encode()
        preview = await client.post(
            "/api/auth/invitations/preview", json={"token": token}
        )
        assert preview.status_code == HTTPStatus.OK, preview.text
        assert preview.json()["user"]["values"]["email"] == "invited@example.com"
        email = next(
            item
            for item in preview.json()["metadata"]["fields"]
            if item["key"] == "email"
        )
        assert email["writable"] is False
        assert preview.json()["user"]["values"]["displayName"] == (
            "Prefilled" if prefill else "Untitled-01"
        )
        body = {
            "token": token,
            "expectedVersion": preview.json()["user"]["version"],
            "values": {"displayName": "Completed", "username": "Invited.User"},
            "password": password_value(),
            "passwordConfirmation": password_value(),
        }
        forbidden = await client.post(
            "/api/auth/invitations/accept",
            json={
                **body,
                "values": {
                    "displayName": "Completed",
                    "username": "Invited.User",
                    "email": "other@example.com",
                },
            },
        )
        assert forbidden.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        for invalid_values in (
            {"displayName": "Completed"},
            {"displayName": "Completed", "username": "short"},
            {"displayName": "Completed", "username": "1invalid.user"},
            {"displayName": "Completed", "username": "invited-user"},
        ):
            rejected = await client.post(
                "/api/auth/invitations/accept", json={**body, "values": invalid_values}
            )
            assert rejected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        mismatch = await client.post(
            "/api/auth/invitations/accept",
            json={**body, "passwordConfirmation": password_value() + " different"},
        )
        assert mismatch.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert await harness.counts() == (2, 1)
        accepted = await client.post("/api/auth/invitations/accept", json=body)
        assert accepted.status_code == HTTPStatus.NO_CONTENT, accepted.text
        assert await harness.counts() == (2, 2)
        assert (
            await client.post("/api/auth/invitations/accept", json=body)
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert (
            await client.post("/api/auth/invitations/preview", json={"token": token})
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        _, user = await login_client(client, "invited@example.com")
        assert user.id == result.json()["user"]["id"]
        assert user.values["displayName"] == "Completed"
        _, by_username = await login_client(client, "INVITED.USER")
        assert by_username.id == user.id

    run_http_scenario(scenario)


def test_new_accounts_reject_legacy_addresses_and_pending_invites_still_activate() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        rejected_user = await client.post(
            "/api/iam/users",
            headers=headers,
            json={
                "email": "new@example.local",
                "displayName": "Rejected",
                "password": password_value(),
            },
        )
        assert rejected_user.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        rejected_invite = await client.post(
            "/api/iam/invitations",
            headers=headers,
            json={"email": "new@xn--a.example.com", "values": {}},
        )
        assert rejected_invite.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        for rejected in (rejected_user, rejected_invite):
            error = rejected.json()["error"]
            assert error["code"] == "VALIDATION_FAILED"
            assert error["details"]["validationMessages"] == [
                {
                    "field": "email",
                    "key": "apiValidationAccountEmail",
                    "values": [],
                    "row": None,
                }
            ]
        assert await harness.counts() == (1, 1)

        result = await client.post(
            "/api/iam/invitations",
            headers=headers,
            json={"email": " PENDING@XN--BCHER-KVA.Example.COM ", "values": {}},
        )
        assert result.status_code == HTTPStatus.CREATED, result.text
        invited = result.json()["user"]
        assert invited["values"]["email"] == "pending@xn--bcher-kva.example.com"
        legacy = "pending@example.test"
        user_id = UUID(invited["id"])
        await set_legacy_email(harness, user_id, legacy)
        token = invite_token(result.json()["url"])
        accepted = await client.post(
            "/api/auth/invitations/accept",
            json={
                "token": token,
                "expectedVersion": invited["version"],
                "values": {"displayName": "Accepted", "username": "legacy.invite"},
                "password": password_value(),
                "passwordConfirmation": password_value(),
            },
        )
        assert accepted.status_code == HTTPStatus.NO_CONTENT, accepted.text
        _, user = await login_client(client, f" {legacy.upper()} ")
        assert user.id == str(user_id)
        assert user.values["email"] == legacy
        admin_csrf, _ = await login_client(client)
        updated = await client.patch(
            f"/api/iam/users/{user_id}",
            headers={"X-CSRF-Token": admin_csrf},
            json={
                "expectedVersion": user.version,
                "values": {"displayName": "Renamed"},
            },
        )
        assert updated.status_code == HTTPStatus.OK, updated.text
        assert updated.json()["values"]["displayName"] == "Renamed"
        assert updated.json()["values"]["email"] == legacy
        assert await harness.counts() == (2, 2)

    run_http_scenario(scenario)


def test_expired_invitation_cannot_activate_user() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        result = await client.post(
            "/api/iam/invitations",
            headers={"X-CSRF-Token": csrf},
            json={"email": "expired@example.com"},
        )
        assert result.status_code == HTTPStatus.CREATED, result.text
        storage = await tables(harness)
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(storage.invitations).values(
                    created_at=datetime.now(UTC) - timedelta(days=2),
                    expires_at=datetime.now(UTC) - timedelta(days=1),
                )
            )
        body = {
            "token": invite_token(result.json()["url"]),
            "expectedVersion": 1,
            "values": {"displayName": "Expired", "username": "Expired.User"},
            "password": password_value(),
            "passwordConfirmation": password_value(),
        }
        assert (
            await client.post("/api/auth/invitations/accept", json=body)
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert await harness.counts() == (2, 1)

    run_http_scenario(scenario)


def test_concurrent_acceptance_and_consumption_rollback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        result = await client.post(
            "/api/iam/invitations",
            headers={"X-CSRF-Token": csrf},
            json={"email": "race@example.com"},
        )
        token = invite_token(result.json()["url"])
        preview = (
            await client.post("/api/auth/invitations/preview", json={"token": token})
        ).json()
        body = {
            "token": token,
            "expectedVersion": preview["user"]["version"],
            "values": {"displayName": "Race", "username": "Race.User"},
            "password": password_value(),
            "passwordConfirmation": password_value(),
        }
        original = InvitationRepository.consume

        async def fail_after_consume(
            repository: InvitationRepository, digest: bytes, now: datetime
        ) -> None:
            await original(repository, digest, now)
            message = "injected activation failure"
            raise RuntimeError(message)

        with monkeypatch.context() as patch:
            patch.setattr(InvitationRepository, "consume", fail_after_consume)
            with pytest.raises(RuntimeError, match="injected activation"):
                await client.post("/api/auth/invitations/accept", json=body)
        assert await harness.counts() == (2, 1)
        again = await client.post(
            "/api/auth/invitations/preview", json={"token": token}
        )
        assert again.json()["user"]["version"] == preview["user"]["version"]
        results = await asyncio.gather(
            *(client.post("/api/auth/invitations/accept", json=body) for _ in range(2))
        )
        assert sorted(item.status_code for item in results) == [
            HTTPStatus.NO_CONTENT,
            HTTPStatus.UNPROCESSABLE_ENTITY,
        ]
        assert await harness.counts() == (2, 2)

    run_http_scenario(scenario)


def test_username_is_readonly_but_self_avatar_needs_no_attachment_role() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, admin = await login_client(client)
        member = await create_test_user(client, csrf)
        headers = {"X-CSRF-Token": csrf}
        grant = await client.post(
            f"/api/iam/users/{member.id}/password-reset",
            headers=headers,
            json={"expectedVersion": member.version},
        )
        token = invite_token(grant.json()["url"])
        accepted = await client.post(
            "/api/auth/password-resets/accept",
            json={
                "token": token,
                "password": password_value(),
                "passwordConfirmation": password_value(),
                "username": "Member.Name_1",
            },
        )
        assert accepted.status_code == HTTPStatus.NO_CONTENT, accepted.text
        updated = await client.get(f"/api/iam/users/{member.id}")
        assert updated.json()["values"]["username"] == "member.name_1"
        csrf, _ = await login_client(client, "member@example.com")
        headers = {"X-CSRF-Token": csrf}
        assert (
            await client.get("/api/auth/profile-metadata")
        ).status_code == HTTPStatus.OK
        denied = await client.patch(
            f"/api/iam/users/{member.id}",
            headers=headers,
            json={
                "expectedVersion": updated.json()["version"],
                "values": {"username": "Changed.Name"},
            },
        )
        assert denied.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert (
            await client.patch(
                f"/api/iam/users/{admin.id}",
                headers=headers,
                json={
                    "expectedVersion": admin.version,
                    "values": {"displayName": "Forbidden"},
                },
            )
        ).status_code == HTTPStatus.FORBIDDEN
        uploaded = await client.post(
            "/api/collaboration/User/attachments",
            headers=headers,
            json={
                "recordId": member.id,
                "fieldKey": "recordImage",
                "filename": "avatar.png",
                "content": "YQ==",
            },
        )
        assert uploaded.status_code == HTTPStatus.OK, uploaded.text
        attachment_id = uploaded.json()["id"]
        image = {
            "original": attachment_id,
            "crop": {"x": 0, "y": 0, "size": 1},
            "variants": {str(size): attachment_id for size in (64, 128, 256, 1024)},
        }
        avatar = await client.patch(
            f"/api/iam/users/{member.id}",
            headers=headers,
            json={
                "expectedVersion": updated.json()["version"],
                "values": {"recordImage": image},
            },
        )
        assert avatar.status_code == HTTPStatus.OK, avatar.text
        assert avatar.json()["values"]["recordImage"] == image
        assert (
            await client.get(f"/api/collaboration/User/attachments/{attachment_id}")
        ).status_code == HTTPStatus.OK
        assert (
            await client.post(
                "/api/collaboration/User/attachments",
                headers=headers,
                json={
                    "recordId": admin.id,
                    "fieldKey": "recordImage",
                    "filename": "avatar.png",
                    "content": "YQ==",
                },
            )
        ).status_code == HTTPStatus.FORBIDDEN
        csrf, user = await login_client(client, "MEMBER.NAME_1")
        assert user.id == member.id
        csrf, _ = await login_client(client)
        for invalid in ("short", "1invalidname", "пользователь", "user-name"):
            response = await client.patch(
                f"/api/iam/users/{user.id}",
                headers={"X-CSRF-Token": csrf},
                json={
                    "expectedVersion": user.version,
                    "values": {"username": invalid},
                },
            )
            assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY

    run_http_scenario(scenario)


def test_auth_schema_verification_preserves_existing_sessions() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        await login_client(client)
        storage = await tables(harness)
        async with harness.database.engine.connect() as connection:
            before = (
                (await connection.execute(select(storage.sessions))).mappings().one()
            )
        registry = await harness.container.get(Registry)
        assert (
            await AuthenticationSchema.upgrade(harness.database.engine, registry)
            is False
        )
        async with harness.database.engine.connect() as connection:
            after = (
                (await connection.execute(select(storage.sessions))).mappings().one()
            )
            assert dict(after) == dict(before)
        assert (
            await AuthenticationSchema.upgrade(harness.database.engine, registry)
            is False
        )
        resumed = await client.get("/api/auth/session")
        assert resumed.status_code == HTTPStatus.OK
        assert resumed.json()["authenticated"] is True

    run_http_scenario(scenario)


def test_admin_can_read_and_renew_invitation_without_exposing_it_to_other_users() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        created = await client.post(
            "/api/iam/invitations",
            headers={"X-CSRF-Token": csrf},
            json={"email": "reissue@example.com"},
        )
        user = created.json()["user"]
        url = created.json()["url"]
        path = f"/api/iam/users/{user['id']}/invitation"
        current = await client.get(path)
        assert current.json()["status"] == "active"
        assert current.json()["url"] == url
        storage = await tables(harness)
        async with harness.database.engine.begin() as connection:
            row = (
                (await connection.execute(select(storage.invitations))).mappings().one()
            )
            assert invite_token(url).encode() not in bytes(row["encrypted_token"])
            await connection.execute(
                update(storage.invitations).values(
                    created_at=datetime.now(UTC) - timedelta(days=2),
                    expires_at=datetime.now(UTC) - timedelta(days=1),
                )
            )
        expired = await client.get(path)
        assert expired.json()["status"] == "expired"
        assert "url" not in expired.json()
        renewed = await client.post(
            path,
            headers={"X-CSRF-Token": csrf},
            json={"expectedVersion": user["version"]},
        )
        assert renewed.status_code == HTTPStatus.CREATED, renewed.text
        assert renewed.json()["url"] != url
        assert (
            await client.post(
                "/api/auth/invitations/preview", json={"token": invite_token(url)}
            )
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        token = invite_token(renewed.json()["url"])
        accepted = await client.post(
            "/api/auth/invitations/accept",
            json={
                "token": token,
                "expectedVersion": user["version"],
                "values": {"username": "Renewed.User", "displayName": "User"},
                "password": password_value(),
                "passwordConfirmation": password_value(),
            },
        )
        assert accepted.status_code == HTTPStatus.NO_CONTENT, accepted.text
        assert (await client.get(path)).json()["status"] == "activated"
        assert (
            await client.post(
                path,
                headers={"X-CSRF-Token": csrf},
                json={"expectedVersion": user["version"]},
            )
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        csrf, _ = await login_client(client, "reissue@example.com")
        assert (await client.get(path)).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.post(
                path,
                headers={"X-CSRF-Token": csrf},
                json={"expectedVersion": user["version"]},
            )
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_remembered_session_survives_idle_and_rotation_without_extending_deadline() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        response = await client.post(
            "/api/auth/login",
            json={
                "email": "admin@example.com",
                "password": password_value(),
                "rememberMe": True,
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert "Max-Age=" in response.headers["set-cookie"]
        storage = await tables(harness)
        async with harness.database.engine.begin() as connection:
            original = (
                (await connection.execute(select(storage.sessions))).mappings().one()
            )
            assert original["absolute_expires_at"] - original[
                "created_at"
            ] == timedelta(days=30)
            assert original["idle_expires_at"] == original["absolute_expires_at"]
            await connection.execute(
                update(storage.sessions).values(
                    last_seen_at=original["created_at"] - timedelta(hours=2)
                )
            )
        rotated = await client.post(
            "/api/auth/rotate", headers={"X-CSRF-Token": response.json()["csrfToken"]}
        )
        assert rotated.status_code == HTTPStatus.OK, rotated.text
        async with harness.database.engine.connect() as connection:
            row = (await connection.execute(select(storage.sessions))).mappings().one()
            assert row["absolute_expires_at"] == original["absolute_expires_at"]
            assert row["idle_expires_at"] == row["absolute_expires_at"]
        ordinary = await client.post(
            "/api/auth/login",
            json={"email": "admin@example.com", "password": password_value()},
        )
        assert ordinary.status_code == HTTPStatus.OK
        assert "Max-Age=" not in ordinary.headers["set-cookie"]
        assert client.cookies.get(COOKIE)

    run_http_scenario(scenario)


def test_username_collision_keeps_invitation_usable() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        links: list[str] = []
        for email in ("first@example.com", "second@example.com"):
            grant = await client.post(
                "/api/iam/invitations",
                headers={"X-CSRF-Token": csrf},
                json={"email": email},
            )
            assert grant.status_code == HTTPStatus.CREATED
            links.append(invite_token(grant.json()["url"]))
        body = {
            "expectedVersion": 1,
            "values": {"displayName": "Member", "username": "Unique.User"},
            "password": password_value(),
            "passwordConfirmation": password_value(),
        }
        assert (
            await client.post(
                "/api/auth/invitations/accept", json={**body, "token": links[0]}
            )
        ).status_code == HTTPStatus.NO_CONTENT
        collision = await client.post(
            "/api/auth/invitations/accept",
            json={
                **body,
                "token": links[1],
                "values": {"displayName": "Member", "username": "UNIQUE.USER"},
            },
        )
        assert collision.status_code == HTTPStatus.CONFLICT
        assert await harness.counts() == (3, 2)
        assert (
            await client.post("/api/auth/invitations/preview", json={"token": links[1]})
        ).status_code == HTTPStatus.OK
        assert (
            await client.post(
                "/api/auth/invitations/accept",
                json={
                    **body,
                    "token": links[1],
                    "values": {"displayName": "Member", "username": "Second.User"},
                },
            )
        ).status_code == HTTPStatus.NO_CONTENT
        assert await harness.counts() == (3, 3)

    run_http_scenario(scenario)
