"""Transfer an actual split-role installation to one CRM database owner."""

import asyncio
import os
from pathlib import Path
from typing import LiteralString, cast
from uuid import uuid4

import psycopg
import pytest
from psycopg import sql
from sqlalchemy.engine import make_url

from mp_crm.bootstrap.system_resources import system_catalogue
from mp_crm.orm.database_roles import ApplicationRoles, apply_grants, prepare_roles
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.identity_database import owned_database
from tests.test_identity_postgres import identity_harness

pytestmark = pytest.mark.integration


def role_password(user: str) -> str:
    return "legacy_only_" + user


def business_definition() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "ConfigItem",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "owner": {"type": "relation"},
        },
        "relations": {
            "owner": {"kind": "many_to_one", "sourceField": "owner", "target": "User"},
        },
    }


async def install_bundled_legacy_storage(raw_url: str, roles: ApplicationRoles) -> None:
    async with identity_harness(raw_url, "public") as owner:
        await owner.install_runtime()
        await owner.bootstrap()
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
    url = make_url(raw_url).set(
        username=roles.publisher, password=role_password(roles.publisher)
    )
    async with identity_harness(
        url.render_as_string(hide_password=False), "public"
    ) as publisher:
        applier = await publisher.container.get(SchemaApplier)
        async with publisher.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection, [parse_definition(business_definition())]
            )


def test_bundled_legacy_database_transfers_only_crm_ownership() -> None:
    raw_url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if raw_url is None:
        pytest.skip("MP_CRM_TEST_DATABASE_URL must name the disposable PostgreSQL")
    roles = ApplicationRoles("legacy_rt_" + uuid4().hex, "legacy_pub_" + uuid4().hex)
    login = "crm_owner_" + uuid4().hex
    migration_path = Path(__file__).resolve().parents[3] / "deploy/migrate-database.sql"
    # Repository SQL with the two psql arguments quoted as PostgreSQL literals.
    migration = cast(
        "LiteralString",
        migration_path.read_text(encoding="utf-8")
        .replace(":'new_owner'", sql.Literal(login).as_string())
        .replace(":'legacy_publisher'", sql.Literal(roles.publisher).as_string()),
    )
    cluster = make_url(raw_url).set(drivername="postgresql", database="postgres")
    with psycopg.connect(
        cluster.render_as_string(hide_password=False), autocommit=True
    ) as maintenance:
        try:
            with owned_database(raw_url) as dedicated_db:
                asyncio.run(install_bundled_legacy_storage(dedicated_db, roles))
                url = make_url(dedicated_db).set(drivername="postgresql")
                with psycopg.connect(
                    url.render_as_string(hide_password=False), autocommit=True
                ) as admin:
                    admin.execute("CREATE TABLE mp_unrelated_data (id int)")
                    with pytest.raises(
                        psycopg.errors.RaiseException, match="CRM tables"
                    ):
                        admin.execute(migration)
                    admin.rollback()
                    assert (
                        admin.execute(
                            "SELECT 1 FROM pg_roles WHERE rolname=%s", (login,)
                        ).fetchone()
                        is None
                    )
                    admin.execute("DROP TABLE mp_unrelated_data")
                    admin.execute(
                        sql.SQL("CREATE ROLE {}").format(sql.Identifier(login))
                    )
                    with pytest.raises(
                        psycopg.errors.RaiseException, match="already exists"
                    ):
                        admin.execute(migration)
                    admin.rollback()
                    admin.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(login)))
                    admin.execute(migration)
                    admin.execute(migration)
                with psycopg.connect(
                    url.set(username=login).render_as_string(hide_password=False)
                ) as owner:
                    assert owner.execute("""
                        SELECT rolcanlogin AND NOT (rolsuper OR rolcreaterole
                            OR rolcreatedb OR rolreplication OR rolbypassrls)
                        FROM pg_roles WHERE rolname=current_user
                    """).fetchone() == (True,)
                    assert owner.execute("""
                        SELECT d.datdba = r.oid AND n.nspowner = r.oid
                        FROM pg_database d, pg_namespace n, pg_roles r
                        WHERE d.datname=current_database() AND n.nspname='public'
                            AND r.rolname=current_user
                    """).fetchone() == (True,)
                    assert owner.execute(
                        'SELECT count(*) FROM "record_User"'
                    ).fetchone() == (1,)
                    assert owner.execute("""
                        SELECT bool_and(pg_get_userbyid(relowner) = current_user)
                        FROM pg_class WHERE relnamespace = 'public'::regnamespace
                            AND relkind = 'r' AND relname LIKE 'rel_config_item_owner_%'
                    """).fetchone() == (True,)
                    assert owner.execute("""
                        SELECT pg_get_userbyid(relowner) = current_user FROM pg_class
                        WHERE oid = 'public.mp_workflow_name_sequence'::regclass
                    """).fetchone() == (True,)
                    assert owner.execute("""
                        SELECT pg_get_userbyid(proowner) = current_user FROM pg_proc
                        WHERE oid = to_regprocedure(
                            'public.mp_publish_delete_identity(uuid)'
                        )
                    """).fetchone() == (True,)
                    owner.execute(
                        'ALTER TABLE "record_ConfigItem" ADD COLUMN migration_probe int'
                    )
                    owner.rollback()
        finally:
            for name in (login, roles.runtime, roles.publisher):
                maintenance.execute(
                    sql.SQL("DROP ROLE IF EXISTS {}").format(sql.Identifier(name))
                )
