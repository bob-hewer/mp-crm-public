"""Additive workflow schema, installed only by the explicit schema publisher."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, cast

from sqlalchemy import func, inspect, select, text

from mp_crm.orm.deployment_state import CompatibleServiceChange
from mp_crm.orm.execution.history_schema import (
    verify_history_storage,
)
from mp_crm.orm.workflows.tables import (
    METADATA,
    history_indexes,
    published_event_index,
    published_version_index,
    runs,
    steps,
    versions,
    workflows,
)
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from collections.abc import Mapping

    from sqlalchemy import Connection
    from sqlalchemy.ext.asyncio import AsyncConnection

CONTRACT_PARTS = 6
LOCK = 710920260922


def _verify(connection: Connection) -> None:
    inspector = inspect(connection)
    for table in METADATA.sorted_tables:
        if {c["name"] for c in inspector.get_columns(table.name)} != set(
            table.c.keys()
        ):
            fail_definition("Incompatible workflow storage")
        if set(inspector.get_pk_constraint(table.name)["constrained_columns"]) != {
            "id"
        }:
            fail_definition("Incompatible workflow storage key")
    verify_history_storage(connection, runs, history_indexes)
    guard = connection.scalar(
        text(
            "SELECT count(*) FROM pg_trigger t "
            "JOIN pg_class c ON c.oid = t.tgrelid "
            "JOIN pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname = current_schema() AND c.relname = 'mp_workflow_version' "
            "AND t.tgname = 'mp_workflow_version_immutable' AND t.tgenabled = 'O'"
        )
    )
    if guard != 1:
        fail_definition("Workflow version immutability guard is missing")


def _guard(connection: Connection) -> None:
    namespace = connection.scalar(select(func.current_schema()))
    if not isinstance(namespace, str):
        fail_definition("Workflow storage needs a schema")
    quote = connection.dialect.identifier_preparer.quote_identifier
    function = f"{quote(namespace)}.mp_workflow_version_immutable"
    table = f"{quote(namespace)}.{quote(versions.name)}"
    connection.exec_driver_sql(
        f"CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql AS $$ "
        "BEGIN RAISE EXCEPTION 'Workflow versions are immutable' "
        "USING ERRCODE = '55000'; END; $$"
    )
    connection.exec_driver_sql(
        "CREATE TRIGGER mp_workflow_version_immutable "
        f"BEFORE UPDATE OR DELETE OR TRUNCATE ON {table} "
        f"FOR EACH STATEMENT EXECUTE FUNCTION {function}()"
    )


def _shared_step_job_contract(
    expected: Mapping[str, str],
    current: Mapping[str, str],
) -> tuple[CompatibleServiceChange, ...]:
    before, after = expected.get(steps.name), current.get(steps.name)
    if not before or not after or before == after:
        return ()
    try:
        raw: object = ast.literal_eval(before)
    except (ValueError, SyntaxError):
        return ()
    if not isinstance(raw, tuple):
        return ()
    parts = list(cast("tuple[object, ...]", raw))
    if len(parts) != CONTRACT_PARTS:
        return ()
    for index in (3, 5):  # Unique constraints and their backing indexes.
        entries = parts[index]
        if not isinstance(entries, list):
            return ()
        parts[index] = [
            entry
            for entry in cast("list[dict[str, object]]", entries)
            if (entry.get("name"), entry.get("column_names"))
            != ("mp_workflow_step_job_id_key", ["job_id"])
        ]
    return (
        (CompatibleServiceChange(steps.name, before, after),)
        if repr(tuple(parts)) == after
        else ()
    )


class WorkflowSchema:
    @staticmethod
    def compatible_service_changes(
        expected: Mapping[str, str], current: Mapping[str, str]
    ) -> tuple[CompatibleServiceChange, ...]:
        """Prove only the additive activation contract; old receipts stay immutable."""
        step_changes = _shared_step_job_contract(expected, current)
        before, after = expected.get(workflows.name), current.get(workflows.name)
        if before is None or after is None or before == after:
            return step_changes
        try:
            raw: object = ast.literal_eval(before)
        except (ValueError, SyntaxError):
            return step_changes
        if not isinstance(raw, tuple):
            return step_changes
        parts = cast("tuple[object, ...]", raw)
        legacy = [
            ("id", "UUID", False, None),
            ("name", "VARCHAR(120)", False, None),
            ("revision", "INTEGER", False, None),
            ("draft_json", "TEXT", False, None),
            ("published_version_id", "UUID", True, None),
            ("updated_at", "TIMESTAMP", False, "clock_timestamp()"),
        ]
        additions = [
            ("active", "BOOLEAN", False, "false"),
            ("activation_generation", "INTEGER", False, "0"),
        ]

        if len(parts) != CONTRACT_PARTS or parts[0] != legacy:
            return step_changes
        upgraded = repr(([*legacy, *additions], *parts[1:]))
        return (
            (*step_changes, CompatibleServiceChange(workflows.name, before, after))
            if upgraded == after
            else step_changes
        )

    @staticmethod
    async def install(connection: AsyncConnection) -> bool:
        await connection.execute(select(func.pg_advisory_xact_lock(LOCK)))
        existing = set(
            await connection.run_sync(lambda c: inspect(c).get_table_names())
        )
        owned = set(METADATA.tables)
        if existing & owned:
            if not owned <= existing:
                fail_definition("Partial workflow storage; explicit repair is required")
            await connection.run_sync(_verify)
            await connection.run_sync(
                lambda c: published_event_index.create(c, checkfirst=True)
            )
            await connection.run_sync(
                lambda c: published_version_index.create(c, checkfirst=True)
            )
            return False
        await connection.run_sync(lambda c: METADATA.create_all(c, checkfirst=False))
        await connection.run_sync(_guard)
        return True
