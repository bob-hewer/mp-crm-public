"""Add auth-private tables only during explicit identity schema installation."""

from sqlalchemy import Connection, Table, func, inspect, select
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.auth.tables import (
    AUTH_REVISION,
    AuthenticationTables,
    authentication_tables,
)
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.identity.tables import SCHEMA_LOCK
from mp_crm.records.registry import Registry
from mp_crm.records.storage import record_table


def _validate(connection: Connection, expected: AuthenticationTables) -> None:
    inspector = inspect(connection)
    for table in (
        expected.marker,
        expected.sessions,
        expected.csrf,
        expected.throttle,
        expected.invitations,
        expected.password_resets,
    ):
        actual = {column["name"] for column in inspector.get_columns(table.name)}
        if actual != set(table.c.keys()):
            message = (
                "Authentication schema columns do not match the installed revision"
            )
            raise IdentitySchemaError(message)
        primary = inspector.get_pk_constraint(table.name)["constrained_columns"]
        if primary != [column.name for column in table.primary_key]:
            message = "Authentication primary key does not match the installed revision"
            raise IdentitySchemaError(message)
    constraints = inspector.get_unique_constraints(expected.sessions.name)
    if not any(item["column_names"] == ["token_hash"] for item in constraints):
        message = "Authentication session tokens must be unique"
        raise IdentitySchemaError(message)
    for table in (
        expected.sessions,
        expected.csrf,
        expected.invitations,
        expected.password_resets,
    ):
        for foreign_key in table.foreign_keys:
            if not any(
                item["constrained_columns"] == [foreign_key.parent.name]
                and item["referred_table"] == foreign_key.column.table.name
                and item["referred_columns"] == [foreign_key.column.name]
                for item in inspector.get_foreign_keys(table.name)
            ):
                message = (
                    "Authentication foreign key does not match the installed revision"
                )
                raise IdentitySchemaError(message)


class AuthenticationSchema:
    @staticmethod
    async def upgrade(engine: AsyncEngine, registry: Registry) -> bool:
        async with engine.begin() as connection:
            await lock_calculations(connection)
            await connection.execute(select(func.pg_advisory_xact_lock(SCHEMA_LOCK)))
            user = await registry.get(connection, "User")
            return await AuthenticationSchema.install(connection, record_table(user))

    @staticmethod
    async def install(connection: AsyncConnection, user_table: Table) -> bool:
        """Participate in the caller-owned schema transaction; never commit here."""
        tables = authentication_tables(user_table)
        existing = set(
            await connection.run_sync(lambda sync: inspect(sync).get_table_names())
        )
        owned = set(tables.marker.metadata.tables)
        present = existing & owned
        if present:
            if tables.marker.name not in present:
                message = "Partial authentication schema; marker is missing"
                raise IdentitySchemaError(message)
            versions = await connection.execute(select(tables.marker.c.revision))
            revisions = list(versions.scalars())
            if present != owned:
                message = "Partial authentication schema; installation made no changes"
                raise IdentitySchemaError(message)
            if revisions != [AUTH_REVISION]:
                message = "Unsupported authentication schema revision"
                raise IdentitySchemaError(message)
            await connection.run_sync(_validate, tables)
            return False
        await connection.run_sync(
            lambda sync: tables.marker.metadata.create_all(sync, checkfirst=False)
        )
        await connection.execute(tables.marker.insert().values(revision=AUTH_REVISION))
        return True
