"""Real PostgreSQL coverage for virtual identity, bearer ACL and key lifecycle."""

from __future__ import annotations

import asyncio
import json
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.api.integration_schemas import IntegrationGrantResponse, IntegrationResponse
from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.identity_cli import run_schema_command
from mp_crm.bootstrap.record_command_ports import UserRecordCommands
from mp_crm.bootstrap.system_resources import system_catalogue
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.auth.api_access import ApiAccess
from mp_crm.core.auth.errors import AuthenticationRequiredError
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.identity.credential_verifier import CredentialVerifier
from mp_crm.core.identity.errors import IdentityConflictError, IdentityNotFoundError
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.i_api_credential_repository import IApiCredentialRepository
from mp_crm.core.identity.i_credential_repository import ICredentialRepository
from mp_crm.core.identity.i_password_hasher import IPasswordHasher
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.identity.user_reader import UserReader
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.orm.execution.tables import events
from mp_crm.orm.identity.api_credentials import api_credential_table
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordNotFoundError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import record_table
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from mp_crm.security.api_tokens import api_token_digest
from tests.test_access_postgres import BUSINESS, permission_rules, setup_access_scenario
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_relations_postgres import SOURCE, prepare_test_records

if TYPE_CHECKING:
    import httpx

    from mp_crm.records.models import ObjectDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_identity_page_batches_credentials_and_bindings() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        service = await harness.container.get(VirtualIdentities)
        expected = [
            (
                await service.create(actor.id, display_name=f"Integration {index:02}")
            ).identity
            for index in range(50)
        ]
        keys = await harness.container.get(IApiCredentialRepository)
        policies = await harness.container.get(IAccessRepository)
        with (
            patch.object(keys, "get_many", new=AsyncMock(wraps=keys.get_many)) as creds,
            patch.object(
                policies, "bindings_many", new=AsyncMock(wraps=policies.bindings_many)
            ) as bindings,
            patch.object(keys, "get", side_effect=AssertionError("N+1 credentials")),
        ):
            actual = await service.list(actor.id)
        assert actual == expected
        assert creds.await_count == 1
        assert bindings.await_count == 2  # noqa: PLR2004 - roles and groups.

    run_identity_scenario(scenario)


async def authenticated_id(harness: IdentityHarness, token: str) -> UUID:
    async def actor(user_id: UUID) -> UUID:
        return user_id

    return await (await harness.container.get(ApiAccess)).execute_actor(
        token, actor, read=True
    )


def test_system_is_real_hidden_identity_and_never_replaces_human_admin() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await run_schema_command("auth-schema-apply", harness.container)
        system = await (await harness.container.get(VirtualIdentities)).ensure_system()
        assert system.id == SYSTEM_USER_ID
        assert system.values["displayName"] == "System"
        assert system.values["isSystemAdministrator"] is True
        admin = await harness.bootstrap()
        accounts = await harness.container.get(IAccountRepository)
        uow = await harness.container.get(IUnitOfWork)
        credentials = await harness.container.get(ICredentialRepository)

        async def inspect_identity() -> None:
            assert await accounts.get(SYSTEM_USER_ID) == system
            assert await credentials.get_hash(SYSTEM_USER_ID) is None
            assert await accounts.get_credentials("system@virtual.invalid") is None
            assert [user.id for user in await accounts.get_administrators()] == [
                admin.id
            ]

        await uow.execute(inspect_identity)
        users = await (await harness.container.get(UserReader)).list(admin.id)
        assert [user.id for user in users] == [admin.id]
        administration = await harness.container.get(UserAdministration)
        # System itself must not count as a recoverable human administrator.
        with pytest.raises(IdentityConflictError, match="last active administrator"):
            await administration.set_blocked(
                SYSTEM_USER_ID, admin.id, admin.version, blocked=True
            )
        with pytest.raises(IdentityNotFoundError):
            await administration.set_blocked(
                admin.id, SYSTEM_USER_ID, system.version, blocked=True
            )
        commands = await harness.container.get(UserRecordCommands)
        await commands.writer.update(
            "User", system.id, system.version, {"displayName": "Unexpected name"}
        )
        with pytest.raises(IdentityConflictError, match="System identity"):
            await (await harness.container.get(VirtualIdentities)).ensure_system()

    run_identity_scenario(scenario)


def test_http_issue_rotate_revoke_is_one_time_secret_and_identity_survives() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, admin = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        created = await client.post(
            "/api/iam/integrations", headers=headers, json={"displayName": "n8n"}
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        grant = IntegrationGrantResponse.model_validate(created.json())
        user_id = UUID(grant.user.id)
        assert grant.user.values["accountType"] == "integration"
        assert grant.user.created_by == admin.id
        assert created.headers["cache-control"] == "no-store"
        assert await authenticated_id(harness, grant.token) == user_id
        listed = await client.get("/api/iam/integrations")
        assert listed.status_code == HTTPStatus.OK, listed.text
        assert grant.token not in listed.text
        assert "digest" not in listed.text
        assert [item["id"] for item in (await client.get("/api/iam/users")).json()] == [
            admin.id
        ]
        async with harness.database.engine.connect() as connection:
            registry = await harness.container.get(Registry)
            table = api_credential_table(
                record_table(await registry.get(connection, "User"))
            )
            row = (await connection.execute(select(table))).mappings().one()
            assert bytes(row["token_digest"]) == api_token_digest(grant.token)
            assert row["prefix"] != grant.token
        rotated = await client.post(
            f"/api/iam/integrations/{user_id}/key", headers=headers
        )
        assert rotated.status_code == HTTPStatus.OK, rotated.text
        fresh = IntegrationGrantResponse.model_validate(rotated.json())
        assert fresh.user.id == grant.user.id
        assert fresh.token != grant.token
        with pytest.raises(AuthenticationRequiredError):
            await authenticated_id(harness, grant.token)
        assert await authenticated_id(harness, fresh.token) == user_id
        revoked = await client.delete(
            f"/api/iam/integrations/{user_id}/key", headers=headers
        )
        assert revoked.status_code == HTTPStatus.OK, revoked.text
        response = IntegrationResponse.model_validate(revoked.json())
        assert response.key is not None
        assert response.key.revoked_at is not None
        with pytest.raises(AuthenticationRequiredError):
            await authenticated_id(harness, fresh.token)
        assert (
            await client.get(f"/api/iam/integrations/{user_id}")
        ).status_code == HTTPStatus.OK
        assert (
            await client.get(f"/api/iam/users/{user_id}")
        ).status_code == HTTPStatus.NOT_FOUND
        avatar = await client.get(str(grant.user.values["generatedAvatar"]))
        assert avatar.status_code == HTTPStatus.OK
        assert avatar.headers["content-type"].startswith("image/svg+xml")
        assert "n8n" not in avatar.text
        assert (
            await client.get(str(grant.user.values["generatedAvatar"]))
        ).text == avatar.text

    run_http_scenario(scenario)


def test_virtual_users_are_hidden_and_system_name_is_protected() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, admin = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        service = await harness.container.get(VirtualIdentities)
        system = await service.ensure_system()
        grant = await service.create(UUID(admin.id), display_name="Automation")
        for identity in (system, grant.identity.user):
            human = await client.get(f"/api/iam/users/{identity.id}")
            assert human.status_code == HTTPStatus.NOT_FOUND, human.text
            edited = await client.patch(
                f"/api/iam/users/{identity.id}",
                headers=headers,
                json={
                    "expectedVersion": identity.version,
                    "values": {"displayName": "Renamed"},
                },
            )
            assert edited.status_code == HTTPStatus.NOT_FOUND, edited.text
        generic = await client.patch(
            f"/api/records/User/{system.id}",
            headers=headers,
            json={
                "expectedVersion": system.version,
                "modelRevision": "0" * 64,
                "values": {"displayName": "Renamed"},
            },
        )
        assert generic.status_code == HTTPStatus.FORBIDDEN, generic.text
        assert (await service.ensure_system()).values["displayName"] == "System"
        choices = await client.post(
            "/api/records/User/labels", headers=headers, json={}
        )
        assert choices.status_code == HTTPStatus.OK, choices.text
        assert choices.json()["total"] == 1
        assert [row["id"] for row in choices.json()["items"]] == [admin.id]
        historical = await client.post(
            "/api/records/User/labels",
            headers=headers,
            json={"ids": [str(system.id), str(grant.identity.user.id)]},
        )
        assert historical.status_code == HTTPStatus.OK, historical.text
        assert {row["label"] for row in historical.json()["items"]} == {
            "System",
            "Automation",
        }

    run_http_scenario(scenario)


def test_bearer_mutations_use_same_acl_authors_and_strict_execution_flags() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "create", "all"),
        )
        service = await harness.container.get(VirtualIdentities)
        grant = await service.create(
            case.admin_id,
            display_name="n8n",
            role_ids=(case.role_id,),
            group_ids=(case.group_id,),
        )
        bearer = {"Authorization": f"Bearer {grant.token}"}
        client.headers.pop("Origin", None)
        client.cookies.clear()
        response = await client.post(
            f"/api/records/{BUSINESS}",
            headers=bearer,
            json={"modelRevision": case.model_revision, "values": {"name": "From n8n"}},
        )
        assert response.status_code == HTTPStatus.CREATED, response.text
        assert response.json()["createdBy"] == str(grant.identity.user.id)
        for flag_headers, ignore_workflows, ignore_n8n in (
            ({}, False, False),
            ({"X-MP-Ignore-N8n-Trigger": "true"}, False, True),
            (
                {"X-MP-Ignore-Workflows": "true", "X-MP-Ignore-N8n-Trigger": "false"},
                True,
                True,
            ),
        ):
            flagged = await client.post(
                f"/api/records/{BUSINESS}",
                headers={**bearer, **flag_headers},
                json={
                    "modelRevision": case.model_revision,
                    "values": {"name": "Header context"},
                },
            )
            assert flagged.status_code == HTTPStatus.CREATED, flagged.text
            async with harness.database.engine.connect() as connection:
                encoded = await connection.scalar(
                    select(events.c.context_json).where(
                        events.c.record_id == UUID(flagged.json()["id"]),
                        events.c.event_type == "record.create",
                    )
                )
            assert isinstance(encoded, str)
            context = ExecutionContext.decode(encoded)
            assert context.suppress_automation is ignore_workflows
            assert context.suppress_n8n is ignore_n8n
        forbidden = await client.post(
            "/api/iam/integrations",
            headers=bearer,
            json={"displayName": "Cannot escalate"},
        )
        assert forbidden.status_code == HTTPStatus.FORBIDDEN, forbidden.text
        malformed = await client.get(
            "/api/openapi.json", headers={**bearer, "X-MP-Ignore-Workflows": "1"}
        )
        assert malformed.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, malformed.text
        invalid = await client.get(
            "/api/openapi.json", headers={"Authorization": "Bearer invalid"}
        )
        assert invalid.status_code == HTTPStatus.UNAUTHORIZED, invalid.text
        assert invalid.headers["www-authenticate"] == "Bearer"
        await permission_rules(harness, case)
        denied = await client.get(
            f"/api/records/{BUSINESS}/{response.json()['id']}", headers=bearer
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        assert await authenticated_id(harness, grant.token) == grant.identity.user.id
        current = grant.identity.user
        await service.set_blocked(
            case.admin_id, current.id, current.version, blocked=True
        )
        blocked = await client.get("/api/openapi.json", headers=bearer)
        assert blocked.status_code == HTTPStatus.UNAUTHORIZED, blocked.text
        blocked_user = await service.get(case.admin_id, current.id)
        await service.set_blocked(
            case.admin_id, current.id, blocked_user.user.version, blocked=False
        )
        # Unblocking never resurrects a credential that blocking revoked.
        with pytest.raises(AuthenticationRequiredError):
            await authenticated_id(harness, grant.token)
        pair = await asyncio.gather(
            service.rotate_key(case.admin_id, grant.identity.user.id),
            service.rotate_key(case.admin_id, grant.identity.user.id),
        )
        states = await asyncio.gather(
            *(authenticated_id(harness, item.token) for item in pair),
            return_exceptions=True,
        )
        assert sum(isinstance(item, UUID) for item in states) == 1
        assert (
            sum(isinstance(item, AuthenticationRequiredError) for item in states) == 1
        )
        new = await service.rotate_key(case.admin_id, current.id)
        assert await authenticated_id(harness, new.token) == current.id

    run_http_scenario(scenario)


def test_rotation_rollback_and_cancelled_authorized_read_preserve_fences() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(VirtualIdentities)
        grant = await service.create(admin.id, display_name="n8n")
        uow = await harness.container.get(IUnitOfWork)

        class RollbackProbeError(RuntimeError):
            pass

        async def failed_rotation() -> None:
            await service.rotate_key(admin.id, grant.identity.user.id)
            raise RollbackProbeError

        with pytest.raises(RollbackProbeError):
            await uow.execute(failed_rotation)
        assert await authenticated_id(harness, grant.token) == grant.identity.user.id
        started = asyncio.Event()
        release = asyncio.Event()

        async def slow_read(actor: UUID) -> UUID:
            started.set()
            await release.wait()
            return actor

        access = await harness.container.get(ApiAccess)
        read = asyncio.create_task(
            access.execute_actor(grant.token, slow_read, read=True)
        )
        await started.wait()
        rotation = asyncio.create_task(
            service.rotate_key(admin.id, grant.identity.user.id)
        )
        try:
            await asyncio.sleep(0.05)
            assert not rotation.done()
            read.cancel()
            with pytest.raises(asyncio.CancelledError):
                await read
            fresh = await asyncio.wait_for(rotation, timeout=5)
        finally:
            release.set()
            await asyncio.gather(read, rotation, return_exceptions=True)
        assert await authenticated_id(harness, fresh.token) == grant.identity.user.id
        with pytest.raises(AuthenticationRequiredError):
            await authenticated_id(harness, grant.token)

    run_identity_scenario(scenario)


def test_workflow_create_and_relations_use_system_author() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await (await harness.container.get(VirtualIdentities)).ensure_system()
        writer = await harness.container.get(RecordWriter)
        context = ExecutionContext(
            case.admin_id, case.admin_id, uuid4(), origin="workflow"
        )
        with execution_context(context):
            source = await writer.create(
                SOURCE, {"name": "Automated"}, actor_id=case.admin_id
            )
            target = await writer.create(
                "RelationTag", {"name": "Automated tag"}, actor_id=case.admin_id
            )
        assert source.created_by == SYSTEM_USER_ID
        assert target.created_by == SYSTEM_USER_ID
        uow = await harness.container.get(IUnitOfWork)
        authorization = await harness.container.get(RecordAuthorization)

        async def revision() -> str:
            return (await authorization.resolve(case.admin_id, SOURCE)).model_revision

        model_revision = await uow.execute(revision, read=True)
        relations = await harness.container.get(AuthorizedRelations)
        address = RelationAddress(SOURCE, "tags", RecordReference(SOURCE, source.id))
        with execution_context(context):
            linked = await relations.mutate(
                case.admin_id,
                RelationRequest(
                    address,
                    source.version,
                    model_revision,
                    "link",
                    RecordReference("RelationTag", target.id),
                ),
            )
            unlinked = await relations.mutate(
                case.admin_id,
                RelationRequest(
                    address,
                    linked.anchor.version,
                    model_revision,
                    "unlink",
                    RecordReference("RelationTag", target.id),
                ),
            )
        assert linked.anchor.updated_by == SYSTEM_USER_ID
        assert unlinked.anchor.updated_by == SYSTEM_USER_ID
        labels = await (
            await harness.container.get(AuthorizedRecordQueries)
        ).author_labels(case.admin_id, SOURCE, source.id)
        author = cast("dict[str, object]", labels["updatedBy"])
        assert author["label"] == "System"
        assert author["avatar"] == f"/api/iam/integrations/{SYSTEM_USER_ID}/avatar.svg"

    run_http_scenario(scenario)


def test_upgrade_preserves_credentials_and_adds_virtual_storage() -> None:
    current_catalogue = system_catalogue()
    previous_definitions: list[ObjectDefinition] = []
    for definition in current_catalogue.definitions():
        source = cast("dict[str, object]", json.loads(definition.snapshot))
        if definition.key == "User":
            fields = cast("dict[str, object]", source["fields"])
            fields.pop("accountType")
            fields.pop("generatedAvatar")
        previous_definitions.append(parse_definition(source))
    previous_catalogue = SystemCatalogue(previous_definitions)

    def previous_factory() -> SystemCatalogue:
        return previous_catalogue

    def current_factory() -> SystemCatalogue:
        return current_catalogue

    async def scenario(harness: IdentityHarness) -> None:
        uow = await harness.container.get(IUnitOfWork)
        commands = await harness.container.get(UserRecordCommands)
        passwords = await harness.container.get(IPasswordHasher)
        credentials = await harness.container.get(ICredentialRepository)

        async def existing_administrator() -> UUID:
            user = await commands.writer.create(
                "User",
                {
                    "email": "admin@example.com",
                    "displayName": "Existing owner",
                    "isSystemAdministrator": True,
                },
            )
            await credentials.insert(user.id, await passwords.hash(password_value()))
            return user.id

        admin_id = await uow.execute(existing_administrator)
        async with harness.database.engine.begin() as connection:
            registry = await harness.container.get(Registry)
            table = api_credential_table(
                record_table(await registry.get(connection, "User"))
            )
            await connection.run_sync(lambda sync: table.drop(sync))
        with patch(
            "mp_crm.bootstrap.database_provider.system_catalogue",
            current_factory,
        ):
            upgraded = create_container(harness.settings)
        try:
            await run_schema_command("auth-schema-apply", upgraded)
            assert (
                await (await upgraded.get(CredentialVerifier)).verify(
                    "admin@example.com", password_value()
                )
                is not None
            )
            users = await (await upgraded.get(UserReader)).list(admin_id)
            assert [user.id for user in users] == [admin_id]
            assert users[0].values["displayName"] == "Existing owner"
            virtual = await upgraded.get(VirtualIdentities)
            assert (await virtual.ensure_system()).id == SYSTEM_USER_ID
            assert (
                await virtual.create(admin_id, display_name="After upgrade")
            ).identity.user.values["accountType"] == "integration"
            assert (
                await (await upgraded.get(SchemaApplier)).upgrade_system_fields() == []
            )
        finally:
            await upgraded.close()

    with patch(
        "mp_crm.bootstrap.database_provider.system_catalogue",
        previous_factory,
    ):
        run_identity_scenario(scenario)


def test_create_rolls_back_invalid_access_and_workflow_author_is_system() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(VirtualIdentities)
        await service.ensure_system()
        with pytest.raises(RecordNotFoundError):
            await service.create(admin.id, display_name="Rollback", role_ids=(uuid4(),))
        assert await service.list(admin.id) == []
        async with harness.database.engine.connect() as connection:
            registry = await harness.container.get(Registry)
            table = api_credential_table(
                record_table(await registry.get(connection, "User"))
            )
            assert await connection.scalar(select(func.count()).select_from(table)) == 0
        writer = await harness.container.get(RecordWriter)
        # Use an ordinary editable field on the existing User; the protected IAM
        # fields stay managed exclusively by their command owner.
        with execution_context(
            ExecutionContext(admin.id, admin.id, uuid4(), origin="workflow")
        ):
            updated = await writer.update(
                "User",
                admin.id,
                admin.version,
                {"displayName": "Workflow edit"},
                actor_id=admin.id,
            )
        assert updated.updated_by == SYSTEM_USER_ID
        reader = await harness.container.get(RecordReader)
        assert (await reader.get("User", admin.id)).updated_by == SYSTEM_USER_ID
        keys = await harness.container.get(IApiCredentialRepository)

        async def no_system_key() -> None:
            assert await keys.get(SYSTEM_USER_ID) is None

        await (await harness.container.get(IUnitOfWork)).execute(
            no_system_key, read=True
        )

    run_identity_scenario(scenario)
