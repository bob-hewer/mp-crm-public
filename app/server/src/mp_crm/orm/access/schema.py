"""Explicit installation of security bindings within the common schema transaction."""

from typing import TYPE_CHECKING

from sqlalchemy import (
    Connection,
    func,
    inspect,
    select,
)
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.orm.access.tables import ACCESS_SCHEMA_REVISION, AccessTables, access_tables
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.identity.tables import SCHEMA_LOCK
from mp_crm.records.errors import fail_definition
from mp_crm.records.registry import Registry
from mp_crm.records.storage import objects_table, record_table

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.records.models import ObjectDefinition


def validate_ownership_changes(
    connection: Connection,
    before: "Sequence[ObjectDefinition]",
    after: "Sequence[ObjectDefinition]",
) -> None:
    """Reject owner removal while any retained role still depends on own scope."""
    existing = {item.key: item for item in before}
    removed = tuple(
        item.key
        for item in after
        if item.key in existing
        and existing[item.key].owner_field is not None
        and item.owner_field is None
    )
    if not removed:
        return
    names = set(inspect(connection).get_table_names())
    if not {"User", "Group", "Role"} <= existing.keys():
        if names & {"mp_access_schema", "access_role_permission"}:
            fail_definition("Ownership changes require complete access metadata")
        return
    user, group, role = (
        record_table(existing[key]) for key in ("User", "Group", "Role")
    )
    tables = access_tables(user, group, role, objects_table)
    owned = {table.name for table in tables.owned()}
    present = names & owned
    if not present:
        return
    if present != owned:
        fail_definition("Ownership changes require complete access policy storage")
    permissions = tables.permissions
    dependency = connection.execute(
        select(permissions.c.object_key, permissions.c.role_id, role.c.name)
        .outerjoin(role, role.c.record_id == permissions.c.role_id)
        .where(
            permissions.c.object_key.in_((*removed, "*")),
            permissions.c.scope == "own",
        )
        .order_by(permissions.c.object_key, permissions.c.role_id)
        .limit(1)
    ).first()
    if dependency is not None:
        key = removed[0] if dependency.object_key == "*" else dependency.object_key
        label = dependency.name or str(dependency.role_id)
        fail_definition(
            f"Cannot disable ownership for '{key}': role '{label}' has own-scope "
            "permissions. Change those permissions first."
        )


def _validate(connection: Connection, tables: AccessTables) -> None:
    inspector = inspect(connection)
    for table in tables.owned():
        names = {item["name"] for item in inspector.get_columns(table.name)}
        primary = inspector.get_pk_constraint(table.name)["constrained_columns"]
        if names != set(table.c.keys()) or primary != [
            item.name for item in table.primary_key
        ]:
            message = "Access schema does not match its installed revision"
            raise AccessSchemaError(message)
        references = inspector.get_foreign_keys(table.name)
        for expected in table.foreign_keys:
            if not any(
                item["constrained_columns"] == [expected.parent.name]
                and item["referred_table"] == expected.column.table.name
                and item["referred_columns"] == [expected.column.name]
                for item in references
            ):
                message = "Access binding refers to an incompatible entity identity"
                raise AccessSchemaError(message)
    for table in (tables.marker, tables.permissions):
        actual = {item["name"] for item in inspector.get_check_constraints(table.name)}
        required = {
            constraint.name
            for constraint in table.constraints
            if constraint.name is not None
        }
        if not required <= actual:
            message = "Access schema is missing required policy constraints"
            raise AccessSchemaError(message)


class AccessSchema:
    @staticmethod
    async def upgrade(engine: AsyncEngine, registry: Registry) -> bool:
        """Upgrade policy storage without publishing object metadata or layouts."""
        async with engine.begin() as connection:
            await lock_calculations(connection)
            await connection.execute(select(func.pg_advisory_xact_lock(SCHEMA_LOCK)))
            return await AccessSchema.install(connection, registry)

    @staticmethod
    async def install(connection: AsyncConnection, registry: Registry) -> bool:
        definitions = [
            await registry.get(connection, key) for key in ("User", "Group", "Role")
        ]
        if any(item.persistence != "system" for item in definitions):
            message = "Access requires registered system User, Group and Role entities"
            raise AccessSchemaError(message)
        tables = access_tables(
            record_table(definitions[0]),
            record_table(definitions[1]),
            record_table(definitions[2]),
            objects_table,
        )
        existing = set(
            await connection.run_sync(lambda sync: inspect(sync).get_table_names())
        )
        owned = {table.name for table in tables.owned()}
        present = existing & owned
        if present:
            if present != owned:
                message = "Partial access schema; no changes were applied"
                raise AccessSchemaError(message)
            rows = (await connection.execute(select(tables.marker))).mappings().all()
            if (
                len(rows) != 1
                or rows[0]["singleton"] is not True
                or rows[0]["schema_revision"] != ACCESS_SCHEMA_REVISION
            ):
                message = "Unsupported access schema revision"
                raise AccessSchemaError(message)
            await connection.run_sync(_validate, tables)
            return False
        await connection.run_sync(
            lambda sync: tables.marker.metadata.create_all(sync, checkfirst=False)
        )
        await connection.execute(
            tables.marker.insert().values(
                singleton=True,
                schema_revision=ACCESS_SCHEMA_REVISION,
                policy_revision=1,
            )
        )
        return True
