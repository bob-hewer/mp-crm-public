"""Verify which password works after an application archive restore."""

from __future__ import annotations

import json
from base64 import b64encode
from http import HTTPStatus
from secrets import token_urlsafe
from typing import TYPE_CHECKING

import pytest

from mp_crm.core.configuration.backup_archive import (
    decode_archive_with_identities,
    encode_archive,
)
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.bootstrap_administrator import BootstrapAdministrator
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.i_password_hasher import IPasswordHasher
from mp_crm.orm.configuration.backup_administration import BackupAdministration
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_LOCAL_EMAIL = "admin@example.com"
_BACKUP_API = "/api/admin/backup"
_SECTIONS = ["records:User", "credentials"]


def _export_admin_archive(
    source_email: str,
    source_password: str,
    *,
    extra_admin: bool = False,
    sections: list[str] | None = None,
) -> str:
    archive = ""

    async def source(harness: IdentityHarness) -> None:
        nonlocal archive
        bootstrap = await harness.container.get(BootstrapAdministrator)
        admin = await bootstrap.execute(
            email=source_email, password=source_password, display_name="Archive Owner"
        )
        await harness.install_runtime()
        uow = await harness.container.get(IUnitOfWork)
        if extra_admin:
            accounts = await harness.container.get(IAccountRepository)
            passwords = await harness.container.get(IPasswordHasher)
            second_hash = await passwords.hash(token_urlsafe(24))
            await uow.execute(
                lambda: accounts.create(
                    "second-admin@example.com",
                    "Second Archive Owner",
                    second_hash,
                    administrator=True,
                    actor_id=admin.user.id,
                )
            )
        backup = await harness.container.get(BackupAdministration)
        content = await uow.execute(
            lambda: backup.export(admin.user.id, sections or _SECTIONS)
        )
        archive = b64encode(content).decode()

    run_identity_scenario(source)
    return archive


@pytest.mark.parametrize("source_email", [_LOCAL_EMAIL, "archive-admin@example.com"])
def test_restore_keeps_local_admin_and_optionally_replaces_the_password(
    source_email: str,
) -> None:
    source_password = token_urlsafe(24)
    sections = ["credentials"] if source_email == _LOCAL_EMAIL else _SECTIONS
    archive = _export_admin_archive(source_email, source_password, sections=sections)

    async def target(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, local = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        credentials_only = {"archive": archive, "selection": ["credentials"]}
        preview = await client.post(
            f"{_BACKUP_API}/preview", headers=headers, json=credentials_only
        )
        assert preview.status_code == HTTPStatus.OK, preview.text
        (conflict,) = preview.json()["conflicts"]
        assert conflict["section"] == "credentials"
        assert conflict["item"] == f'auth_credential/["{local.id}"]'
        assert conflict["title"] == _LOCAL_EMAIL
        replacements = {conflict["token"]: conflict["revision"]}
        for payload, skipped in (
            ({"archive": archive, "replacements": replacements}, 0),
            (credentials_only, 1),
        ):
            result = await client.post(
                f"{_BACKUP_API}/restore", headers={"X-CSRF-Token": csrf}, json=payload
            )
            assert result.status_code == HTTPStatus.OK, result.text
            assert result.json()["skippedConflicts"] == skipped
            assert result.json()["changedRecords"] == 0
            csrf, _ = await login_client(client)
        result = await client.post(
            f"{_BACKUP_API}/restore",
            headers={"X-CSRF-Token": csrf},
            json={
                "archive": archive,
                "selection": sections,
                "replacements": replacements,
            },
        )
        assert result.status_code == HTTPStatus.OK, result.text
        assert result.json()["changedRecords"] == 0
        assert (await client.get("/api/auth/me")).status_code == HTTPStatus.OK
        old_login = await client.post(
            "/api/auth/login",
            json={"email": _LOCAL_EMAIL, "password": password_value()},
        )
        assert old_login.status_code == HTTPStatus.UNAUTHORIZED
        _, restored = await login_client(client, _LOCAL_EMAIL, source_password)
        assert restored.id == local.id
        assert restored.values == local.values
        if source_email != _LOCAL_EMAIL:
            replaced_login = await client.post(
                "/api/auth/login",
                json={"email": source_email, "password": source_password},
            )
            assert replaced_login.status_code == HTTPStatus.UNAUTHORIZED

    run_http_scenario(target)


def test_archive_with_different_admin_hashes_leaves_local_password_intact() -> None:
    archive = _export_admin_archive(_LOCAL_EMAIL, token_urlsafe(24), extra_admin=True)

    async def target(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, local = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        discovered = await client.post(
            f"{_BACKUP_API}/preview", headers=headers, json={"archive": archive}
        )
        assert discovered.status_code == HTTPStatus.OK, discovered.text
        assert "credentials" in {
            section["key"] for section in discovered.json()["sections"]
        }
        applied = await client.post(
            f"{_BACKUP_API}/restore", headers=headers, json={"archive": archive}
        )
        assert applied.status_code == HTTPStatus.OK, applied.text
        rejected = await client.post(
            f"{_BACKUP_API}/restore",
            headers=headers,
            json={"archive": archive, "selection": _SECTIONS},
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert (
            rejected.json()["error"]["details"]["issues"][0]["reason"]
            == "conflictingCredentials"
        )
        _, unchanged = await login_client(client)
        assert unchanged.id == local.id

    run_http_scenario(target)


def test_unusable_credential_is_rejected_before_an_approved_replacement() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, local = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        selection = {"selection": ["credentials"]}
        exported = await client.post(
            f"{_BACKUP_API}/export", headers=headers, json=selection
        )
        assert exported.status_code == HTTPStatus.OK
        sections, hints = decode_archive_with_identities(exported.content)
        rows = json.loads(sections["credentials"])
        token = f'auth_credential/["{local.id}"]'
        invalid_value = token_urlsafe(34)
        rows[token]["password_hash"] = invalid_value
        archive = encode_archive({"credentials": pack_json(rows)}, identity_hints=hints)
        payload = selection | {"archive": b64encode(archive).decode()}
        discovery = await client.post(
            f"{_BACKUP_API}/preview", headers=headers, json=payload
        )
        assert discovery.status_code == HTTPStatus.OK
        (conflict,) = discovery.json()["conflicts"]
        accepted = payload | {"replacements": {conflict["token"]: conflict["revision"]}}
        for endpoint, status in (
            ("preview", HTTPStatus.OK),
            ("restore", HTTPStatus.UNPROCESSABLE_ENTITY),
        ):
            result = await client.post(
                f"{_BACKUP_API}/{endpoint}", headers=headers, json=accepted
            )
            assert result.status_code == status
            assert invalid_value not in result.text
            report = (
                result.json()
                if endpoint == "preview"
                else result.json()["error"]["details"]
            )
            assert report["issues"][0]["field"] == "credential"
        _, unchanged = await login_client(client)
        assert unchanged.id == local.id

    run_http_scenario(scenario)
