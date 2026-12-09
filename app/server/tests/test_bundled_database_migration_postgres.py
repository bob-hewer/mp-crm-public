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
from mp_crm.orm.backup_roles import configure_restore_login, restore_role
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


@pytest.mark.parametrize(
    ("shared_runtime", "external_owner"),
    [(False, False), (True, False), (False, True)],
)
def test_legacy_adoption_retains_owner_and_only_drops_dedicated_roles(
    *,
    shared_runtime: bool,
    external_owner: bool,
) -> None:
    raw_url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if raw_url is None:
        pytest.skip("MP_CRM_TEST_DATABASE_URL must name the disposable PostgreSQL")
    roles = ApplicationRoles("legacy_rt_" + uuid4().hex, "legacy_pub_" + uuid4().hex)
    restore = restore_role(roles.publisher)
    retained = "legacy_owner_" + uuid4().hex
    script = (
        Path(__file__).resolve().parents[3] / "deploy/adopt-legacy-database.sql"
    ).read_text(encoding="utf-8")
    for key, name in (
        ("legacy_runtime", roles.runtime),
        ("legacy_publisher", roles.publisher),
        ("legacy_restore", restore),
    ):
        script = script.replace(f":'{key}'", sql.Literal(name).as_string())
    migration = cast("LiteralString", script)

    async def create_restore(raw_database: str) -> None:
        async with (
            identity_harness(raw_database, "public") as owner,
            owner.database.engine.begin() as connection,
        ):
            await connection.run_sync(configure_restore_login, roles, "c" * 64)

    cluster = make_url(raw_url).set(drivername="postgresql", database="postgres")
    with psycopg.connect(
        cluster.render_as_string(hide_password=False), autocommit=True
    ) as maintenance:
        try:
            with (
                owned_database(raw_url) as external_db,
                owned_database(raw_url) as legacy_db,
            ):
                shared = make_url(external_db).set(drivername="postgresql")
                legacy = make_url(legacy_db).set(drivername="postgresql")
                if external_owner:
                    maintenance.execute(
                        sql.SQL("CREATE ROLE {} LOGIN CREATEROLE PASSWORD {}").format(
                            sql.Identifier(retained),
                            sql.Literal(role_password(retained)),
                        )
                    )
                    assert legacy.database is not None
                    maintenance.execute(
                        sql.SQL("ALTER DATABASE {} OWNER TO {}").format(
                            sql.Identifier(legacy.database), sql.Identifier(retained)
                        )
                    )
                    legacy = legacy.set(
                        username=retained, password=role_password(retained)
                    )
                setup_url = legacy.set(
                    drivername="postgresql+psycopg"
                ).render_as_string(hide_password=False)
                if shared_runtime:
                    # This role will receive a grant after the normal alpha role setup.
                    with psycopg.connect(
                        shared.render_as_string(hide_password=False), autocommit=True
                    ) as other:
                        other.execute("CREATE TABLE unrelated_records (id int)")
                asyncio.run(install_bundled_legacy_storage(setup_url, roles))
                asyncio.run(create_restore(setup_url))
                if shared_runtime:
                    with psycopg.connect(
                        shared.render_as_string(hide_password=False), autocommit=True
                    ) as other:
                        other.execute(
                            sql.SQL("GRANT SELECT ON unrelated_records TO {}").format(
                                sql.Identifier(roles.runtime)
                            )
                        )
                with psycopg.connect(
                    legacy.render_as_string(hide_password=False), autocommit=True
                ) as owner:
                    original = owner.execute("SELECT current_user").fetchone()
                    owner.execute(migration)
                    owner.execute(migration)
                    assert owner.execute(
                        'SELECT count(*) FROM "record_User"'
                    ).fetchone() == (1,)
                    assert (
                        owner.execute("""
                        SELECT pg_get_userbyid(relowner)
                        FROM pg_class WHERE oid = 'public."record_ConfigItem"'::regclass
                    """).fetchone()
                        == original
                    )
                    assert owner.execute(
                        "SELECT rolname FROM pg_roles WHERE rolname=ANY(%s)",
                        ([roles.runtime, roles.publisher, restore],),
                    ).fetchall() == ([(roles.runtime,)] if shared_runtime else [])
                if shared_runtime:
                    with psycopg.connect(
                        shared.render_as_string(hide_password=False)
                    ) as other:
                        assert other.execute(
                            "SELECT has_table_privilege(%s, 'unrelated_records', 'SELECT')",  # noqa: E501 - SQL fixture.
                            (roles.runtime,),
                        ).fetchone() == (True,)
        finally:
            for name in (restore, roles.runtime, roles.publisher, retained):
                maintenance.execute(
                    sql.SQL("DROP ROLE IF EXISTS {}").format(sql.Identifier(name))
                )
