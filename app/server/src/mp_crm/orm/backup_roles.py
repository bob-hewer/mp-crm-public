"""Provision the isolated restore login using deployment-owner credentials."""

import hashlib
import os
import secrets
from pathlib import Path

from sqlalchemy import Connection, inspect, text

from mp_crm.orm.configuration.backup_supplement import SECTIONS
from mp_crm.orm.database_roles import (
    ApplicationRoles,
    DatabaseRoleError,
    deployment_role_context,
)

RESTORE_SUFFIX = "_restore"
PG_NAME_LIMIT = 63
KEY_HEX_LENGTH = 64


def restore_role(publisher: str) -> str:
    if len(publisher) + len(RESTORE_SUFFIX) > PG_NAME_LIMIT:
        return (
            publisher[:42]
            + "_"
            + hashlib.sha256(publisher.encode()).hexdigest()[:12]
            + "_restore"
        )
    return publisher + RESTORE_SUFFIX


def restore_secret(path: Path, *, create: bool = False) -> str:
    if create:
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            pass
        else:
            with os.fdopen(fd, "w", encoding="ascii") as output:
                output.write(secrets.token_hex(32))
    value = path.read_text(encoding="ascii").strip()
    if len(value) != KEY_HEX_LENGTH or not all(
        char in "0123456789abcdef" for char in value
    ):
        msg = "Invalid internal restore credential"
        raise DatabaseRoleError(msg)
    return value


def configure_restore_login(
    connection: Connection,
    roles: ApplicationRoles,
    password: str,
    *,
    grants: bool = True,
) -> None:
    owner, schema = deployment_role_context(connection, roles)
    role = restore_role(roles.publisher)
    if role in {owner, roles.runtime}:
        msg = "Restore login must be separate from existing database roles"
        raise DatabaseRoleError(msg)
    quote = connection.dialect.identifier_preparer.quote_identifier
    existing = connection.execute(
        text(
            "SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, "
            "rolbypassrls FROM pg_roles WHERE rolname=:role"
        ),
        {"role": role},
    ).first()
    memberships = set(
        connection.scalars(
            text(
                "SELECT p.rolname FROM pg_auth_members m "
                "JOIN pg_roles r ON r.oid=m.member "
                "JOIN pg_roles p ON p.oid=m.roleid WHERE r.rolname=:role"
            ),
            {"role": role},
        )
    )
    if existing is not None and (any(existing) or memberships != {roles.publisher}):
        msg = "Existing restore login has unexpected role grants"
        raise DatabaseRoleError(msg)
    connection.execute(
        text(
            "SELECT set_config('mp_crm.restore_role', :role, true), "
            "set_config('mp_crm.restore_secret', :secret, true)"
        ),
        {"role": role, "secret": password},
    )
    connection.execute(
        text("""
        DO $roles$ DECLARE role_name text := current_setting('mp_crm.restore_role');
        BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
                EXECUTE format('CREATE ROLE %I LOGIN INHERIT',role_name);
            END IF;
            EXECUTE format('ALTER ROLE %I PASSWORD %L',role_name,
                           current_setting('mp_crm.restore_secret'));
        END $roles$
    """)
    )
    connection.exec_driver_sql(f"GRANT {quote(roles.publisher)} TO {quote(role)}")
    if not grants:
        return
    selected = {name for group in SECTIONS.values() for name in group}
    inspector = inspect(connection)
    for table in inspector.get_table_names(schema=schema):
        target = f"{quote(schema)}.{quote(table)}"
        if (
            table in selected
            or table == "record_identity"
            or table.startswith("record_")
        ):
            connection.exec_driver_sql(
                f"GRANT SELECT, INSERT, UPDATE ON {target} TO {quote(role)}"
            )
        if table in selected:
            for column in inspector.get_columns(table, schema=schema):
                if not column.get("identity"):
                    continue
                sequence = connection.scalar(
                    text("SELECT pg_get_serial_sequence(:table, :col)"),
                    {"table": target, "col": column["name"]},
                )
                # pg_get_serial_sequence returns a server-quoted qualified identifier.
                connection.exec_driver_sql(
                    f"GRANT UPDATE ON SEQUENCE {sequence} TO {quote(role)}"
                )
        if table == "mp_access_schema":
            connection.exec_driver_sql(
                f"GRANT UPDATE (policy_revision) ON {target} TO {quote(role)}"
            )
