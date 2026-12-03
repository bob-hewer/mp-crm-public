"""Explicit execution installation; incompatible tables are never silently adopted."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import (
    CheckConstraint,
    UniqueConstraint,
    func,
    inspect,
    select,
    text,
)

from mp_crm.core.execution.errors import ExecutionSchemaError
from mp_crm.orm.execution.cache_revisions import CACHE_DOMAINS, read_revisions
from mp_crm.orm.execution.compatibility import (
    compatible_execution_changes,
    is_retention_proof_index,
)
from mp_crm.orm.execution.history_schema import (
    compatible_history_changes,
    verify_history_storage,
)
from mp_crm.orm.execution.routing_schema import (
    compatible_routing_changes,
)
from mp_crm.orm.execution.tables import (
    METADATA,
    SCHEMA_LOCK,
    SCHEMA_REVISION,
    audit,
    cache_revisions,
    command_replays,
    events,
    history_index,
    history_pending_index,
    jobs,
    marker,
    retention_proof_index,
)

if TYPE_CHECKING:
    from collections.abc import Mapping

    from sqlalchemy import Connection
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.orm.deployment_state import CompatibleServiceChange


_IMMUTABLE_FUNCTION = "mp_execution_immutable"
_TRIGGER = "mp_execution_append_only"


async def _seed_cache_revisions(connection: AsyncConnection) -> None:
    await connection.execute(
        cache_revisions.insert(),
        [{"domain": domain, "revision": 1} for domain in sorted(CACHE_DOMAINS)],
    )


def _install_guard(connection: Connection) -> None:
    namespace = connection.scalar(select(func.current_schema()))
    if not isinstance(namespace, str):
        raise ExecutionSchemaError
    quote = connection.dialect.identifier_preparer.quote_identifier
    function = f"{quote(namespace)}.{quote(_IMMUTABLE_FUNCTION)}"
    existing = connection.scalar(select(func.to_regprocedure(function + "()")))
    if existing is not None:
        raise ExecutionSchemaError
    connection.exec_driver_sql(
        "CREATE FUNCTION "
        f"{function}"
        "() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPT"
        "ION 'Execution history is append only' USING ERRCODE = '5500"
        "0'; END; $$"
    )
    for table in (audit, events):
        qualified = f"{quote(namespace)}.{quote(table.name)}"
        connection.exec_driver_sql(
            "CREATE TRIGGER "
            f"{quote(_TRIGGER)}"
            " BEFORE UPDATE OR DELETE OR TRUNCATE ON "
            f"{qualified}"
            " FOR EACH STATEMENT EXECUTE FUNCTION "
            f"{function}"
            "()"
        )


def _verify(connection: Connection) -> None:
    inspector = inspect(connection)
    for table in METADATA.sorted_tables:
        columns = {item["name"] for item in inspector.get_columns(table.name)}
        if columns != set(table.c.keys()):
            raise ExecutionSchemaError
        if set(inspector.get_pk_constraint(table.name)["constrained_columns"]) != {
            column.name for column in table.primary_key
        }:
            raise ExecutionSchemaError
        actual_checks = {
            item["name"] for item in inspector.get_check_constraints(table.name)
        }
        expected_checks = {
            item.name for item in table.constraints if isinstance(item, CheckConstraint)
        }
        if not expected_checks <= actual_checks:
            raise ExecutionSchemaError
        expected_unique = {
            tuple(column.name for column in item.columns)
            for item in table.constraints
            if isinstance(item, UniqueConstraint)
        }
        actual_unique = {
            tuple(item["column_names"])
            for item in inspector.get_unique_constraints(table.name)
        }
        if not expected_unique <= actual_unique:
            raise ExecutionSchemaError
        expected_fks = {
            (key.parent.name, key.column.table.name, key.column.name)
            for key in table.foreign_keys
        }
        actual_fks = {
            (left, item["referred_table"], right)
            for item in inspector.get_foreign_keys(table.name)
            for left, right in zip(
                item["constrained_columns"], item["referred_columns"], strict=True
            )
        }
        if not expected_fks <= actual_fks:
            raise ExecutionSchemaError
    verify_history_storage(connection, jobs, (history_index, history_pending_index))
    replay_columns = {
        item["name"]: item for item in inspector.get_columns(command_replays.name)
    }
    expiry_indexes = {
        item["name"]: item for item in inspector.get_indexes(command_replays.name)
    }
    expiry_index = expiry_indexes.get("mp_command_replay_expiry")
    if (
        replay_columns["expires_at"]["nullable"]
        or expiry_index is None
        or expiry_index["column_names"] != ["expires_at"]
        or expiry_index["unique"]
    ):
        raise ExecutionSchemaError
    retention_index = next(
        (
            item
            for item in inspector.get_indexes(audit.name)
            if item["name"] == retention_proof_index.name
        ),
        None,
    )
    if retention_index is None or not is_retention_proof_index(retention_index):
        raise ExecutionSchemaError
    rows = connection.execute(
        text(
            "SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oi"
            "d=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WH"
            "ERE n.nspname=current_schema() AND t.tgname=:name AND t.tg"
            "enabled IN ('O','A')"
        ),
        {"name": _TRIGGER},
    ).scalars()
    if set(rows) != {audit.name, events.name}:
        raise ExecutionSchemaError


class ExecutionSchema:
    @staticmethod
    def compatible_service_changes(
        expected: Mapping[str, str], current: Mapping[str, str]
    ) -> tuple[CompatibleServiceChange, ...]:
        return (
            *compatible_execution_changes(expected, current),
            *compatible_history_changes(expected, current),
            *compatible_routing_changes(expected, current),
        )

    @staticmethod
    async def install(connection: AsyncConnection) -> bool:
        await connection.execute(select(func.pg_advisory_xact_lock(SCHEMA_LOCK)))
        existing = set(
            await connection.run_sync(lambda sync: inspect(sync).get_table_names())
        )
        owned = set(METADATA.tables)
        present = existing & owned
        if present:
            if marker.name not in present:
                raise ExecutionSchemaError
            rows = tuple(
                (
                    await connection.execute(
                        select(marker.c.revision).where(marker.c.singleton == 1)
                    )
                ).scalars()
            )
            if present != owned or rows != (SCHEMA_REVISION,):
                raise ExecutionSchemaError
            await connection.run_sync(_verify)
            await read_revisions(connection)
            return False
        await connection.run_sync(
            lambda sync: METADATA.create_all(sync, checkfirst=False)
        )
        await connection.run_sync(_install_guard)
        await connection.execute(
            marker.insert().values(singleton=1, revision=SCHEMA_REVISION)
        )
        await _seed_cache_revisions(connection)
        return True
