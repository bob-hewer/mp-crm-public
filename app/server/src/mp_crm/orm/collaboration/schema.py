from typing import Literal

from sqlalchemy import Connection, inspect, text
from sqlalchemy.ext.asyncio import AsyncConnection

from mp_crm.core.execution.errors import ExecutionSchemaError
from mp_crm.orm.collaboration.tables import METADATA, favorites

_LEGACY_CLEANUP_BODY = """
BEGIN
    INSERT INTO mp_blob_deletion (backend, blob_key)
    VALUES (OLD.backend, OLD.blob_key) ON CONFLICT DO NOTHING;
    RETURN OLD;
END
"""
_CLEANUP_BODY = """
BEGIN
    EXECUTE pg_catalog.format(
        'INSERT INTO %I.mp_blob_deletion (backend, blob_key) '
        'VALUES ($1, $2) ON CONFLICT DO NOTHING', TG_TABLE_SCHEMA
    ) USING OLD.backend, OLD.blob_key;
    RETURN OLD;
END
"""
_AFTER_DELETE_ROW = 9


def _guard_kind(connection: Connection) -> Literal["missing", "legacy", "installed"]:
    row = connection.execute(
        text("""
        SELECT p.prosrc, p.prosecdef, t.tgtype, t.tgenabled
        FROM pg_trigger t
        JOIN pg_class c ON c.oid=t.tgrelid
        JOIN pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_proc p ON p.oid=t.tgfoid
        WHERE n.nspname=current_schema() AND c.relname='mp_attachment'
          AND t.tgname='mp_attachment_cleanup' AND p.proname='mp_queue_blob_deletion'
          AND p.pronamespace=n.oid
    """)
    ).one_or_none()
    if row is None:
        return "missing"
    body = " ".join(str(row[0]).split())
    if (
        body
        not in {" ".join(_CLEANUP_BODY.split()), " ".join(_LEGACY_CLEANUP_BODY.split())}
        or row[1]
        or row[2] != _AFTER_DELETE_ROW
        or row[3] not in {"O", "A"}
    ):
        raise ExecutionSchemaError
    return "installed" if body == " ".join(_CLEANUP_BODY.split()) else "legacy"


async def install_collaboration(connection: AsyncConnection) -> None:
    existing = set(
        await connection.run_sync(lambda sync: inspect(sync).get_table_names())
    )
    owned = set(METADATA.tables)
    if existing & owned == owned - {favorites.name}:
        await connection.run_sync(lambda sync: favorites.create(sync, checkfirst=True))
        existing.add(favorites.name)
    if existing & owned and existing & owned != owned:
        raise ExecutionSchemaError
    if not existing & owned:
        await connection.run_sync(
            lambda sync: METADATA.create_all(sync, checkfirst=False)
        )
    await connection.run_sync(_verify)
    # Publication verifies existing shared storage; only deployment owns service
    # tables/functions. Replacing the trigger on every publication required the
    # publisher to carry unrelated owner privileges.
    guard = await connection.run_sync(_guard_kind)
    if guard == "installed":
        return
    create = "CREATE OR REPLACE" if guard == "legacy" else "CREATE"
    await connection.execute(
        text(
            create + " FUNCTION mp_queue_blob_deletion() RETURNS trigger "
            "LANGUAGE plpgsql AS $$ " + _CLEANUP_BODY + " $$"
        )
    )
    if guard == "legacy":
        return
    await connection.execute(
        text("""
        CREATE TRIGGER mp_attachment_cleanup AFTER DELETE ON mp_attachment
        FOR EACH ROW EXECUTE FUNCTION mp_queue_blob_deletion()
    """)
    )


def _verify(connection: Connection) -> None:
    inspector = inspect(connection)
    for table in METADATA.tables.values():
        columns = inspector.get_columns(table.name)
        if {item["name"] for item in columns} != set(table.c.keys()):
            raise ExecutionSchemaError
        if inspector.get_pk_constraint(table.name)["constrained_columns"] != [
            column.name for column in table.primary_key
        ]:
            raise ExecutionSchemaError
        foreign_keys = inspector.get_foreign_keys(table.name)
        for constraint in table.foreign_key_constraints:
            expected = [
                (element.parent.name, element.column.name, element.column.table.name)
                for element in constraint.elements
            ]
            if not any(
                list(
                    zip(
                        row["constrained_columns"],
                        row["referred_columns"],
                        [row["referred_table"]] * len(row["referred_columns"]),
                        strict=True,
                    )
                )
                == expected
                for row in foreign_keys
            ):
                raise ExecutionSchemaError
