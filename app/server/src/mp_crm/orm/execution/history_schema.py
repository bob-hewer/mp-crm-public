"""Exact additive history storage owned by the existing execution/run schemas."""

import ast
from collections.abc import Mapping
from typing import cast

from sqlalchemy import Connection, DateTime, Index, Table, inspect

from mp_crm.core.execution.errors import ExecutionSchemaError
from mp_crm.orm.deployment_state import (
    CompatibleServiceChange,
    canonical_index_definition,
)
from mp_crm.orm.execution.compatibility import ContractValue
from mp_crm.orm.execution.tables import history_index, history_pending_index, jobs
from mp_crm.orm.workflows.tables import history_indexes, runs

CONTRACT_PARTS = 6
HISTORY_COLUMN = ("history_purged_at", "TIMESTAMP", True, None)
PENDING_COLUMN = ("history_cleanup_pending", "BOOLEAN", False, "false")


def install_history_storage(
    connection: Connection, table: Table, indexes: tuple[Index, ...]
) -> None:
    columns = {item["name"] for item in inspect(connection).get_columns(table.name)}
    expected = set(table.c.keys())
    if table is jobs and "recipient_key" not in columns:
        expected.remove("recipient_key")
    if columns == expected - {
        "history_purged_at",
        "history_cleanup_pending",
    }:
        quote = connection.dialect.identifier_preparer.quote_identifier
        connection.exec_driver_sql(
            f"ALTER TABLE {quote(table.name)} "
            "ADD COLUMN history_purged_at timestamptz, "
            "ADD COLUMN history_cleanup_pending boolean NOT NULL DEFAULT false"
        )
    elif columns != expected:
        raise ExecutionSchemaError
    for index in indexes:
        index.create(connection, checkfirst=True)
    verify_history_storage(connection, table, indexes)


def verify_history_storage(
    connection: Connection, table: Table, indexes: tuple[Index, ...]
) -> None:
    inspector = inspect(connection)
    column = next(
        (
            item
            for item in inspector.get_columns(table.name)
            if item["name"] == "history_purged_at"
        ),
        None,
    )
    if (
        column is None
        or not column["nullable"]
        or not isinstance(column["type"], DateTime)
        or not column["type"].timezone
        or column["default"] is not None
    ):
        raise ExecutionSchemaError
    pending = next(
        (
            item
            for item in inspector.get_columns(table.name)
            if item["name"] == "history_cleanup_pending"
        ),
        None,
    )
    if (
        pending is None
        or pending["nullable"]
        or str(pending["type"]) != "BOOLEAN"
        or pending["default"] != "false"
    ):
        raise ExecutionSchemaError
    physical = {
        item["name"]: canonical_index_definition(item)
        for item in inspector.get_indexes(table.name)
    }
    for index in indexes:
        if physical.get(index.name) != index_contract(index):
            raise ExecutionSchemaError


def index_contract(index: Index) -> dict[str, ContractValue]:
    options: dict[str, ContractValue] = {"postgresql_include": []}
    if str(index.name).endswith("expiry"):
        options["postgresql_where"] = "(history_purged_at IS NULL)"
    elif str(index.name).endswith("retired"):
        options["postgresql_where"] = "history_cleanup_pending"
    return {
        "name": str(index.name),
        "unique": False,
        "column_names": [column.name for column in index.columns],
        "include_columns": [],
        "dialect_options": options,
    }


def compatible_history_changes(
    expected: Mapping[str, str], current: Mapping[str, str]
) -> tuple[CompatibleServiceChange, ...]:
    changes: list[CompatibleServiceChange] = []
    for table, indexes in (
        (jobs, (history_index, history_pending_index)),
        (runs, history_indexes),
    ):
        before, after = expected.get(table.name), current.get(table.name)
        if before is None or after is None:
            continue
        old, new = _contract(before), _contract(after)
        if old is None or new is None:
            continue
        # Literal parsing is untrusted; exact list operations below need no eval.
        if not isinstance(new[0], list) or not isinstance(new[5], list):
            continue
        columns: list[object] = list(cast("list[object]", new[0]))
        physical_indexes: list[object] = list(cast("list[object]", new[5]))
        if HISTORY_COLUMN not in columns or PENDING_COLUMN not in columns:
            continue
        columns.remove(HISTORY_COLUMN)
        columns.remove(PENDING_COLUMN)
        missing = False
        for index in indexes:
            contract = index_contract(index)
            if contract not in physical_indexes:
                missing = True
                break
            physical_indexes.remove(contract)
        if not missing and (columns, *new[1:5], physical_indexes) == old:
            changes.append(CompatibleServiceChange(table.name, before, after))
    return tuple(changes)


def _contract(raw: str) -> tuple[object, ...] | None:
    try:
        value: object = ast.literal_eval(raw)
    except ValueError, SyntaxError:
        return None
    if not isinstance(value, tuple):
        return None
    result = cast("tuple[object, ...]", value)
    return result if len(result) == CONTRACT_PARTS else None
