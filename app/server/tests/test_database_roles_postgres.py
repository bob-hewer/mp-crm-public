"""Real logins, denied SQL and preserved publication on disposable PostgreSQL."""

from __future__ import annotations

import asyncio
import json
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import select, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError

from mp_crm.bootstrap.application import create_app
from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.publisher_cli import create_publisher_app
from mp_crm.bootstrap.system_resources import system_catalogue
from mp_crm.core.config import Settings
from mp_crm.orm.database import Database
from mp_crm.orm.database_roles import (
    ApplicationRoles,
    DatabaseRoleError,
    apply_grants,
    prepare_roles,
)
from mp_crm.orm.deployment_state import CONTRACTS, STATE
from mp_crm.orm.execution.runtime_admission import RuntimeAdmission
from mp_crm.orm.factory_schema import factory_schema_table, read_factory_digest
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.records.definitions import parse_definition
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from tests.test_auth_postgres import COOKIE, ORIGIN, create_test_user, login_client
from tests.test_factory_schema_postgres import factory
from tests.test_identity_postgres import IdentityHarness, run_identity_scenario
from tests.test_metadata_lifecycle_http import publication

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping
    from pathlib import Path

    from dishka import AsyncContainer
    from fastapi import FastAPI

pytestmark = pytest.mark.integration


def role_password(user: str) -> str:
    return "roles_test_only_'$" + user


def business_definition() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "ConfigItem",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "status": {
                "type": "enum",
                "config": {
                    "options": ["active"],
                    "allowCustomOptions": True,
                },
            },
            "owner": {"type": "relation"},
        },
        "relations": {
            "owner": {"kind": "many_to_one", "sourceField": "owner", "target": "User"}
        },
        "indexes": [{"key": "nameSearch", "fields": ["name"], "method": "gin_trgm"}],
    }


@dataclass
class RoleHarness:
    owner: IdentityHarness
    roles: ApplicationRoles
    runtime_settings: Settings
    publisher_settings: Settings
    runtime: Database
    publisher: Database
    publisher_container: AsyncContainer

    async def install_runtime(self, configuration_root: Path) -> None:
        self.publisher_settings.configuration_source_root = configuration_root
        await self.owner.install_runtime()
        async with self.owner.database.engine.begin() as connection:
            await connection.run_sync(
                apply_grants, self.roles, system_catalogue().definitions()
            )


def run_roles_scenario(scenario: Callable[[RoleHarness], Awaitable[None]]) -> None:
    async def execute(owner: IdentityHarness) -> None:
        await owner.bootstrap()
        roles = ApplicationRoles("roles_rt_" + uuid4().hex, "roles_pub_" + uuid4().hex)
        quote = owner.database.engine.dialect.identifier_preparer.quote_identifier
        async with owner.database.engine.begin() as connection:
            await connection.run_sync(
                prepare_roles,
                roles,
                role_password(roles.runtime),
                role_password(roles.publisher),
            )
            await connection.run_sync(
                apply_grants, roles, system_catalogue().definitions()
            )

        def settings(user: str) -> Settings:
            url = make_url(owner.settings.database_url.get_secret_value()).set(
                username=user, password=role_password(user)
            )
            return Settings.model_validate(
                {
                    "env": "test",
                    "database_url": url.render_as_string(hide_password=False),
                }
            )

        runtime_settings, publisher_settings = (
            settings(roles.runtime),
            settings(roles.publisher),
        )
        runtime = Database(runtime_settings)
        publisher_container = create_container(publisher_settings)
        publisher = await publisher_container.get(Database)
        try:
            await scenario(
                RoleHarness(
                    owner,
                    roles,
                    runtime_settings,
                    publisher_settings,
                    runtime,
                    publisher,
                    publisher_container,
                )
            )
        finally:
            await runtime.close()
            await publisher_container.close()
            # Cleanup transfers test objects back before dropping cluster roles;
            # the outer identity harness then drops only its unique schema.
            async with owner.database.engine.begin() as connection:
                owner_role = str(await connection.scalar(text("SELECT current_user")))
                await connection.execute(
                    text(
                        f"REASSIGN OWNED BY {quote(roles.publisher)} "
                        f"TO {quote(owner_role)}"
                    )
                )
                for role in (roles.runtime, roles.publisher):
                    await connection.execute(text(f"DROP OWNED BY {quote(role)}"))
                    await connection.execute(text(f"DROP ROLE {quote(role)}"))

    run_identity_scenario(execute, timeout=90)


async def denied(database: Database, statement: str) -> None:
    with pytest.raises(DBAPIError) as caught:
        async with database.engine.begin() as connection:
            await connection.execute(text(statement))
    assert getattr(caught.value.orig, "sqlstate", None) == "42501"


def test_runtime_epoch_admission_uses_both_real_logins_without_delete_or_ddl(
    tmp_path: Path,
) -> None:
    async def scenario(case: RoleHarness) -> None:
        await case.install_runtime(tmp_path)
        publisher = RuntimeAdmission(case.publisher.engine, capacity=5)
        runtime = RuntimeAdmission(case.runtime.engine, capacity=5)
        try:
            first, second = await asyncio.gather(publisher.start(), runtime.start())
            assert first.generation == second.generation == 1
            assert first.ready_at == second.ready_at
            async with case.publisher.engine.begin() as connection:
                await publisher.validate(connection)
            async with case.runtime.engine.begin() as connection:
                await runtime.validate(connection)
            for database in (case.publisher, case.runtime):
                for statement in (
                    "DELETE FROM mp_execution_runtime",
                    "TRUNCATE mp_execution_runtime",
                    "ALTER TABLE mp_execution_runtime ADD COLUMN unexpected text",
                ):
                    await denied(database, statement)
        finally:
            await publisher.close()
            await runtime.close()

    run_roles_scenario(scenario)


def test_runtime_login_cannot_ddl_modify_audit_or_assume_privileged_role() -> None:
    async def scenario(case: RoleHarness) -> None:
        async with case.runtime.engine.connect() as connection:
            assert (
                await connection.scalar(text("SELECT current_user"))
                == case.roles.runtime
            )
            assert await connection.scalar(text("SELECT count(*) FROM mp_audit_entry"))
        async with case.owner.database.engine.connect() as connection:
            owner_role = str(await connection.scalar(text("SELECT current_user")))
        for statement in (
            "CREATE TABLE compromised (id integer)",
            "CREATE TEMP TABLE compromised (id integer)",
            "CREATE SCHEMA compromised",
            "ALTER TABLE record_identity ADD COLUMN compromised integer",
            "DROP TABLE record_identity CASCADE",
            "ALTER TABLE mp_audit_entry DISABLE TRIGGER ALL",
            "UPDATE mp_audit_entry SET details_json='{}'",
            "DELETE FROM mp_audit_entry",
            "TRUNCATE mp_audit_entry CASCADE",
            "UPDATE mp_domain_event SET payload_json='{}'",
            "UPDATE mp_registry_field SET type='short_text'",
            "UPDATE mp_registry_publication SET generation=999",
            f"SET ROLE {case.roles.publisher}",
            f"SET ROLE {owner_role}",
            "SET session_replication_role=replica",
        ):
            await denied(case.runtime, statement)
        await denied(case.publisher, "SELECT * FROM auth_credential")
        await denied(case.publisher, "UPDATE auth_api_credential SET revoked_at=now()")
        await denied(case.publisher, "DELETE FROM access_user_role")
        await denied(case.publisher, "UPDATE auth_session SET revoked_at=now()")
        await denied(case.publisher, "ALTER TABLE mp_audit_entry DISABLE TRIGGER ALL")
        for statement in (
            'UPDATE "record_User" SET "isSystemAdministrator"=true',
            'UPDATE "record_User" SET "blockedAt"=NULL, "credentialVersion"=1',
            'DELETE FROM "record_User"',
            'ALTER TABLE "record_User" ADD COLUMN compromised text',
            'UPDATE "record_Group" SET disabled=false',
            'UPDATE "record_Role" SET "systemKey"=\'administrator\'',
            "DELETE FROM access_group_member",
            "UPDATE access_role_permission SET scope='all'",
            "UPDATE record_identity SET deleted_at=NULL",
            "DELETE FROM record_identity",
            "INSERT INTO record_identity(id) VALUES (gen_random_uuid())",
            "SELECT mp_publish_system_field('User', '{}'::jsonb)",
        ):
            await denied(
                case.runtime
                if "mp_publish_system_field" in statement
                else case.publisher,
                statement,
            )

    run_roles_scenario(scenario)


def test_owner_capability_reinstall_excludes_writable_schema_from_search_path() -> None:
    async def scenario(case: RoleHarness) -> None:
        async with case.owner.database.engine.begin() as connection:
            namespace = str(await connection.scalar(text("SELECT current_schema()")))
            quote = connection.dialect.identifier_preparer.quote_identifier
            for signature in (
                "mp_publish_system_field(text,jsonb)",
                "mp_publish_delete_identity(uuid)",
            ):
                # Model the preceding installed configuration. Deployment must
                # replace it on existing owner functions as well as new installs.
                await connection.execute(
                    text(
                        f"ALTER FUNCTION {quote(namespace)}.{signature} "
                        f"SET search_path=pg_catalog,{quote(namespace)},pg_temp"
                    )
                )
            await connection.run_sync(
                apply_grants, case.roles, system_catalogue().definitions()
            )
        async with case.runtime.engine.connect() as connection:
            installed = list(
                await connection.execute(
                    text(
                        "SELECT p.proname,p.prosecdef,p.proconfig,"
                        "pg_get_userbyid(p.proowner) FROM pg_proc p "
                        "JOIN pg_namespace n ON n.oid=p.pronamespace "
                        "WHERE n.nspname=current_schema() AND p.proname IN "
                        "('mp_publish_system_field','mp_publish_delete_identity')"
                    )
                )
            )
            assert {row[0] for row in installed} == {
                "mp_publish_system_field",
                "mp_publish_delete_identity",
            }
            for _name, security_definer, configuration, owner in installed:
                assert security_definer is True
                assert configuration == ["search_path=pg_catalog, pg_temp"]
                assert owner not in {case.roles.runtime, case.roles.publisher}

    run_roles_scenario(scenario)


def test_receipts_are_owner_written_and_retired_user_fields_stay_protected() -> None:
    async def scenario(case: RoleHarness) -> None:
        registry = await case.owner.container.get(Registry)
        first = SchemaApplier(case.owner.database.engine, registry, factory(1))
        second = SchemaApplier(case.owner.database.engine, registry, factory(2))
        async with case.owner.database.engine.begin() as owner:
            await owner.run_sync(CONTRACTS.create, checkfirst=True)
            await owner.run_sync(STATE.create, checkfirst=True)
            await first.reconcile_factory_schema(owner)
            await second.reconcile_factory_schema(owner)
            retired = (await registry.get(owner, "User")).field("obsolete")
            await owner.run_sync(apply_grants, case.roles, factory(2).definitions())
        for database in (case.runtime, case.publisher):
            async with database.engine.connect() as connection:
                assert (
                    await read_factory_digest(connection)
                    == second.factory_schema_digest()
                )
                for table in (factory_schema_table, CONTRACTS, STATE):
                    await connection.execute(select(table))
                    assert not await connection.scalar(
                        text(
                            "SELECT has_table_privilege("
                            "current_user,:table,'REFERENCES')"
                        ),
                        {"table": table.name},
                    )
            for statement in (
                "UPDATE mp_factory_schema SET snapshot=snapshot",
                "DELETE FROM mp_factory_schema",
                "UPDATE mp_deployment_contract SET version=version",
                "DELETE FROM mp_deployment_state",
            ):
                await denied(database, statement)
        payload = json.dumps(
            {
                "operation": "drop",
                "key": "obsolete",
                "type": "integer",
                "fieldId": str(retired.id),
            }
        )
        with pytest.raises(DBAPIError) as caught:
            async with case.publisher.engine.begin() as publisher:
                await publisher.execute(
                    text(
                        "SELECT mp_publish_system_field('User', "
                        "CAST(:payload AS jsonb))"
                    ),
                    {"payload": payload},
                )
        assert getattr(caught.value.orig, "sqlstate", None) == "42501"
        async with case.owner.database.engine.begin() as owner:
            await owner.execute(text("UPDATE mp_factory_schema SET snapshot=snapshot"))
            assert (
                await owner.scalar(text('SELECT obsolete FROM "record_User"'))
                is not None
            )

    run_roles_scenario(scenario)


def test_publisher_creates_runtime_usable_tables_and_owner_can_upgrade() -> None:
    async def scenario(case: RoleHarness) -> None:
        applier = await case.publisher_container.get(SchemaApplier)

        async with case.publisher.engine.begin() as connection:
            await applier.apply_definitions(
                connection, [parse_definition(business_definition())]
            )
            await connection.execute(
                text("UPDATE mp_record_generated_draft SET allocations=allocations")
            )
        await denied(
            case.publisher, "UPDATE mp_record_generated_draft SET actor_id=actor_id"
        )
        async with case.runtime.engine.begin() as connection:
            assert (
                await connection.scalar(
                    text('SELECT count(*) FROM "record_ConfigItem"')
                )
                == 0
            )
            assert (
                await connection.scalar(
                    text(
                        "SELECT has_table_privilege(current_user, "
                        "'\"record_ConfigItem\"', 'INSERT,UPDATE,DELETE')"
                    )
                )
                is True
            )
        await denied(
            case.runtime, 'ALTER TABLE "record_ConfigItem" ADD COLUMN attack text'
        )
        await _upgrade(case)

    async def _upgrade(case: RoleHarness) -> None:
        schema = await case.owner.container.get(IdentitySchema)
        async with case.owner.database.engine.begin() as connection:
            await schema.upgrade_registry_storage(connection)
            await connection.execute(
                text("CREATE TABLE mp_roles_upgrade_probe(id integer)")
            )
            await connection.run_sync(
                apply_grants, case.roles, system_catalogue().definitions()
            )
        async with case.runtime.engine.begin() as connection:
            await connection.execute(
                text("INSERT INTO mp_roles_upgrade_probe VALUES (1)")
            )
        await denied(
            case.runtime, "ALTER TABLE mp_roles_upgrade_probe ADD COLUMN attack text"
        )
        # Owner rolls back an unsuccessful schema upgrade; the current runtime
        # remains usable with exactly the previously committed privileges.
        async with case.owner.database.engine.connect() as connection:
            transaction = await connection.begin()
            await connection.execute(
                text("ALTER TABLE mp_roles_upgrade_probe ADD COLUMN next integer")
            )
            await connection.run_sync(
                apply_grants, case.roles, system_catalogue().definitions()
            )
            await transaction.rollback()
        async with case.runtime.engine.connect() as connection:
            assert (
                await connection.scalar(
                    text("SELECT count(*) FROM mp_roles_upgrade_probe")
                )
                == 1
            )
            assert (
                await connection.scalar(
                    text(
                        "SELECT count(*) FROM information_schema.columns "
                        "WHERE table_schema=current_schema() "
                        "AND table_name='mp_roles_upgrade_probe' AND column_name='next'"
                    )
                )
                == 0
            )

    run_roles_scenario(scenario)


def test_reconciliation_revokes_stale_column_grants_and_rejects_unsafe_roles() -> None:
    async def scenario(case: RoleHarness) -> None:
        quote = case.owner.database.engine.dialect.identifier_preparer.quote_identifier
        async with case.owner.database.engine.begin() as connection:
            await connection.execute(
                text(
                    "GRANT UPDATE (details_json) ON mp_audit_entry TO "
                    f"{quote(case.roles.runtime)}"
                )
            )
            await connection.execute(
                text(
                    "GRANT UPDATE (revoked_at) ON auth_session TO "
                    f"{quote(case.roles.publisher)}"
                )
            )
            await connection.run_sync(
                apply_grants, case.roles, system_catalogue().definitions()
            )
        await denied(case.runtime, "UPDATE mp_audit_entry SET details_json='{}'")
        await denied(case.publisher, "UPDATE auth_session SET revoked_at=now()")
        async with case.owner.database.engine.connect() as connection:
            transaction = await connection.begin()
            owner_role = str(await connection.scalar(text("SELECT current_user")))
            await connection.execute(
                text(f"GRANT {quote(owner_role)} TO {quote(case.roles.runtime)}")
            )
            with pytest.raises(DatabaseRoleError):
                await connection.run_sync(
                    apply_grants, case.roles, system_catalogue().definitions()
                )
            await transaction.rollback()
            transaction = await connection.begin()
            await connection.execute(
                text(
                    "CREATE SCHEMA compromised AUTHORIZATION "
                    f"{quote(case.roles.runtime)}"
                )
            )
            with pytest.raises(DatabaseRoleError):
                await connection.run_sync(
                    apply_grants, case.roles, system_catalogue().definitions()
                )
            await transaction.rollback()
        await denied(case.runtime, "CREATE SCHEMA compromised")

    run_roles_scenario(scenario)


def test_typed_system_capabilities_deny_iam_and_sql_injection() -> None:
    async def scenario(case: RoleHarness) -> None:
        field_id = str(uuid4())

        async def command(payload: Mapping[str, object], entity: str = "User") -> None:
            async with case.publisher.engine.begin() as connection:
                await connection.execute(
                    text(
                        "SELECT mp_publish_system_field(:entity, "
                        "CAST(:payload AS jsonb))"
                    ),
                    {"entity": entity, "payload": json.dumps(payload)},
                )

        base: dict[str, object] = {
            "operation": "add",
            "key": "customNumber",
            "type": "integer",
            "fieldId": field_id,
        }
        await command(base)
        async with case.owner.database.engine.connect() as connection:
            builtin_id = str(
                (await Registry().get(connection, "User")).field("email").id
            )
            user_id = (await Registry().get(connection, "User")).id
        for entity, payload in (
            ("Group", base),
            ("Role", base),
            ("User;DROP TABLE record_identity", base),
            ("User", base | {"key": "bad; DROP TABLE record_identity"}),
            (
                "User",
                base | {"key": "other", "type": "text); DROP TABLE record_identity"},
            ),
            ("User", base | {"operation": "sql", "sql": "DROP TABLE record_identity"}),
            ("User", base | {"operation": "check", "fieldId": builtin_id}),
            ("User", {"operation": "index_drop", "key": "emailUnique"}),
            (
                "User",
                {
                    "operation": "index_add",
                    "key": "custom",
                    "fields": ["isSystemAdministrator"],
                    "method": "btree",
                    "unique": False,
                },
            ),
            (
                "User",
                {
                    "operation": "index_add",
                    "key": "custom",
                    "fields": ["customNumber; DROP TABLE record_identity"],
                    "method": "btree",
                    "unique": False,
                },
            ),
            (
                "User",
                {
                    "operation": "index_add",
                    "key": "custom",
                    "fields": ["customNumber"],
                    "method": "btree); DROP TABLE record_identity",
                    "unique": False,
                },
            ),
        ):
            with pytest.raises(DBAPIError) as caught:
                await command(payload, entity)
            assert getattr(caught.value.orig, "sqlstate", None) == "42501"
        for operation in ("add", "drop", "check", "backfill"):
            with pytest.raises(DBAPIError) as caught:
                await command(
                    base
                    | {
                        "operation": operation,
                        "key": "isSystemAdministrator",
                        "type": "boolean",
                        "value": True,
                    }
                )
            assert getattr(caught.value.orig, "sqlstate", None) == "42501"
        for payload in (
            base
            | {
                "operation": "check",
                "config": {"min": "0); DROP TABLE record_identity; --"},
                "archived": False,
                "required": False,
            },
            base
            | {
                "operation": "backfill",
                "value": "0); UPDATE record_User SET isSystemAdministrator=true; --",
            },
        ):
            with pytest.raises(DBAPIError) as caught:
                await command(payload)
            assert getattr(caught.value.orig, "sqlstate", None) == "22P02"
        async with case.publisher.engine.begin() as connection:
            with pytest.raises(DBAPIError) as caught:
                await connection.execute(
                    text("SELECT mp_publish_delete_identity(:target)"),
                    {"target": user_id},
                )
            assert getattr(caught.value.orig, "sqlstate", None) == "42501"
        async with case.owner.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    text(
                        'SELECT count(*) FROM "record_User" '
                        'WHERE "isSystemAdministrator"'
                    )
                )
                == 1
            )
            assert (
                await connection.scalar(
                    text("SELECT count(*) FROM record_identity WHERE object_id=:id"),
                    {"id": user_id},
                )
                == 1
            )

    run_roles_scenario(scenario)


def add_user_extensions(bundle: dict[str, object]) -> None:
    user_document = next(
        item
        for item in cast("list[dict[str, object]]", bundle["entities"])
        if item["key"] == "User"
    )
    cast("dict[str, object]", user_document["fields"]).update(
        {
            "customLabel": {
                "type": "short_text",
                "required": True,
                "defaultValue": "Operator",
                "config": {"maxLength": 40},
            },
            "customNumber": {
                "type": "integer",
                "defaultValue": 3,
                "config": {"min": 0, "max": 10},
            },
            "customTags": {
                "type": "string_array",
                "defaultValue": ["one"],
                "config": {"maxItems": 3},
            },
            "customState": {
                "type": "enum",
                "defaultValue": "active",
                "config": {"options": ["active", "paused"]},
            },
        }
    )
    cast("list[object]", user_document["indexes"]).append(
        {
            "key": "customLabelIndex",
            "fields": ["customLabel"],
            "method": "gin_trgm",
        }
    )


async def assert_user_defaults(database: Database) -> None:
    async with database.engine.connect() as connection:
        row = (
            await connection.execute(
                text(
                    'SELECT "customLabel", "customNumber", "customTags", '
                    '"customState" FROM "record_User"'
                )
            )
        ).one()
        assert tuple(row) == ("Operator", 3, ["one"], "active")


def test_isolated_http_publication_preserves_auth_acl_and_runtime_crud(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(case: RoleHarness) -> None:
        async with role_http_client(case, tmp_path, monkeypatch) as (
            client,
            csrf,
            publisher_client,
            api,
        ):
            exported = (await client.get("/api/admin/configuration/export")).json()
            bundle = cast("dict[str, object]", exported["bundle"])
            config_item = business_definition()
            cast("list[object]", config_item["indexes"]).append(
                {"key": "ownerName", "fields": ["owner", "name"], "unique": True}
            )
            cast("list[object]", bundle["entities"]).append(config_item)
            add_user_extensions(bundle)
            planned = await client.post(
                "/api/admin/configuration/plan",
                json={"bundle": bundle},
                headers={"X-CSRF-Token": csrf},
            )
            assert planned.status_code == HTTPStatus.OK, planned.text
            payload = {
                "bundle": bundle,
                "expectedRevision": planned.json()["baseRevision"],
                "expectedSourceDigest": planned.json()["sourceDigest"],
            }
            # The isolated process verifies CSRF itself; the proxy trusts no actor ID.
            blocked = await client.post(
                "/api/admin/configuration/publish", json=payload
            )
            assert blocked.status_code == HTTPStatus.FORBIDDEN, blocked.text
            saved = await client.post(
                "/api/admin/configuration/publish",
                json=payload,
                headers={"X-CSRF-Token": csrf},
            )
            assert saved.status_code == HTTPStatus.OK, saved.text
            await assert_user_defaults(case.publisher)
            metadata = await client.get("/api/metadata/objects/ConfigItem")
            record = {
                "modelRevision": metadata.json()["modelRevision"],
                "values": {
                    "name": "runtime",
                    "owner": (await client.get("/api/auth/me")).json()["id"],
                },
            }
            created = await client.post(
                "/api/records/ConfigItem",
                json=record,
                headers={"X-CSRF-Token": csrf},
            )
            assert created.status_code == HTTPStatus.CREATED, created.text
            duplicate = await client.post(
                "/api/records/ConfigItem", json=record, headers={"X-CSRF-Token": csrf}
            )
            assert duplicate.status_code == HTTPStatus.CONFLICT, duplicate.text
            async with case.runtime.engine.connect() as connection:
                # The runtime can maintain tuples through record commands only.
                writable = await connection.execute(
                    text(
                        "SELECT has_table_privilege(oid, 'INSERT,UPDATE,DELETE') "
                        "FROM pg_class "
                        "WHERE relnamespace=current_schema()::regnamespace "
                        "AND relkind='r' AND starts_with(relname, 'rel_unique_')"
                    )
                )
                assert writable.scalars().all() == [False]
            assert (
                await client.get("/api/records/ConfigItem/" + created.json()["id"])
            ).status_code == HTTPStatus.OK
            appended = await client.post(
                "/api/records/ConfigItem/fields/status/options",
                json={
                    "modelRevision": metadata.json()["modelRevision"],
                    "label": "Custom",
                },
                headers={"X-CSRF-Token": csrf},
            )
            assert appended.status_code == HTTPStatus.CREATED, appended.text
            current = (await client.get("/api/admin/configuration/export")).json()
            removed = await client.post(
                "/api/admin/configuration/lifecycle",
                json={
                    "objectKey": "ConfigItem",
                    "kind": "field",
                    "key": "status",
                    "operation": "hard",
                    "confirmation": "status",
                    "expectedRevision": current["revision"],
                },
                headers={"X-CSRF-Token": csrf},
            )
            assert removed.status_code == HTTPStatus.OK, removed.text
            current = (await client.get("/api/admin/configuration/export")).json()
            user_removed = await client.post(
                "/api/admin/configuration/lifecycle",
                json={
                    "objectKey": "User",
                    "kind": "field",
                    "key": "customLabel",
                    "operation": "hard",
                    "confirmation": "customLabel",
                    "expectedRevision": current["revision"],
                },
                headers={"X-CSRF-Token": csrf},
            )
            assert user_removed.status_code == HTTPStatus.OK, user_removed.text
            await create_test_user(client, csrf)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=api),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            ) as member:
                member_csrf, _user = await login_client(member, "member@example.com")
                forbidden = await member.post(
                    "/api/admin/configuration/publish",
                    json=payload,
                    headers={"X-CSRF-Token": member_csrf},
                )
                assert forbidden.status_code == HTTPStatus.FORBIDDEN, forbidden.text
            # A forged internal request cannot omit authenticated session/ACL.
            async with publisher_client() as internal:
                denied_response = await internal.post(
                    "/api/admin/configuration/publish",
                    json=payload,
                    headers={"Origin": ORIGIN, "X-CSRF-Token": csrf},
                )
                assert denied_response.status_code == HTTPStatus.UNAUTHORIZED, (
                    denied_response.text
                )
                assert (
                    await internal.post("/api/auth/login", json={})
                ).status_code == HTTPStatus.NOT_FOUND
                assert (
                    await internal.get(
                        "/api/iam/users",
                        headers={
                            "Cookie": COOKIE + "=" + str(client.cookies.get(COOKIE))
                        },
                    )
                ).status_code == HTTPStatus.NOT_FOUND
            async with case.owner.database.engine.connect() as connection:
                assert (
                    await Registry().get(connection, "ConfigItem")
                ).key == "ConfigItem"

    run_roles_scenario(scenario)


@asynccontextmanager
async def role_http_client(
    case: RoleHarness, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> AsyncGenerator[
    tuple[httpx.AsyncClient, str, Callable[..., httpx.AsyncClient], FastAPI]
]:
    await case.install_runtime(tmp_path)
    publisher_app = create_publisher_app(case.publisher_settings)
    case.runtime_settings.publisher_url = "http://publisher.internal"
    api = create_app(case.runtime_settings)

    def publisher_client(**kwargs: object) -> httpx.AsyncClient:
        del kwargs
        return httpx.AsyncClient(
            transport=httpx.ASGITransport(app=publisher_app),
            base_url="http://publisher.internal",
            trust_env=False,
        )

    monkeypatch.setattr("mp_crm.api.publication_proxy.AsyncClient", publisher_client)
    async with AsyncExitStack() as stack:
        await stack.enter_async_context(api.router.lifespan_context(api))
        await stack.enter_async_context(
            publisher_app.router.lifespan_context(publisher_app)
        )
        client = await stack.enter_async_context(
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=api),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            )
        )
        csrf, _admin = await login_client(client)
        yield client, csrf, publisher_client, api


def test_isolated_root_backfill_uses_runtime_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario(case: RoleHarness) -> None:
        async with role_http_client(case, tmp_path, monkeypatch) as (
            client,
            csrf,
            _,
            _api,
        ):
            definition = {
                "formatVersion": 2,
                "key": "RootRole",
                "titleField": "name",
                "fields": {"name": {"type": "short_text"}},
                "ui": {"tasksEnabled": True},
            }
            bundle = (await client.get("/api/admin/configuration/export")).json()[
                "bundle"
            ]
            bundle["entities"].append(definition)
            saved = await publication(client, bundle, {"X-CSRF-Token": csrf})
            assert saved.status_code == HTTPStatus.OK, saved.text
            await assert_runtime_root_backfill(client, csrf, case)

    run_roles_scenario(scenario)


async def assert_runtime_root_backfill(
    client: httpx.AsyncClient, csrf: str, case: RoleHarness
) -> None:
    headers = {"X-CSRF-Token": csrf}
    metadata = (await client.get("/api/metadata/objects/RootRole")).json()
    row = await client.post(
        "/api/records/RootRole",
        json={
            "modelRevision": metadata["modelRevision"],
            "values": {"name": "Existing"},
        },
        headers=headers,
    )
    assert row.is_success, row.text
    active = await client.post(
        "/api/pipelines/RootRole/activate", json={}, headers=headers
    )
    assert active.is_success, active.text
    state = await client.get(
        "/api/task-planning/contexts/RootRole/" + row.json()["id"] + "/root"
    )
    assert state.is_success, state.text
    assert state.json()["active"], state.text
    async with case.publisher.engine.connect() as publisher:
        assert not await publisher.scalar(
            text("SELECT has_table_privilege('record_identity','INSERT')")
        )
        assert (
            await publisher.scalar(
                text("SELECT count(*) FROM mp_crm_task_root_backfill")
            )
            == 0
        )
