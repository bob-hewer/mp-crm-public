"""Additive durable recipient hint, with an exact service-contract proof."""

import ast
from collections.abc import Mapping
from typing import cast

from sqlalchemy import Connection, inspect

from mp_crm.core.execution.errors import ExecutionSchemaError
from mp_crm.orm.deployment_state import CompatibleServiceChange
from mp_crm.orm.execution.history_schema import compatible_history_changes
from mp_crm.orm.execution.tables import jobs

ROUTING_COLUMN = ("recipient_key", "VARCHAR(64)", True, None)
CONTRACT_PARTS = 6


def install_routing_storage(connection: Connection) -> None:
    columns = {item["name"] for item in inspect(connection).get_columns(jobs.name)}
    if columns == set(jobs.c.keys()) - {"recipient_key"}:
        connection.exec_driver_sql(
            "ALTER TABLE mp_durable_job ADD COLUMN recipient_key varchar(64)"
        )
    elif columns != set(jobs.c.keys()):
        raise ExecutionSchemaError


def compatible_routing_changes(
    expected: Mapping[str, str], current: Mapping[str, str]
) -> tuple[CompatibleServiceChange, ...]:
    before, after = expected.get(jobs.name), current.get(jobs.name)
    if before is None or after is None:
        return ()
    try:
        value: object = ast.literal_eval(after)
    except (ValueError, SyntaxError):
        return ()
    if not isinstance(value, tuple):
        return ()
    parts = cast("tuple[object, ...]", value)
    if len(parts) != CONTRACT_PARTS or not isinstance(parts[0], list):
        return ()
    columns = list(cast("list[object]", parts[0]))
    if ROUTING_COLUMN not in columns:
        return ()
    columns.remove(ROUTING_COLUMN)
    legacy = repr((columns, *parts[1:]))
    compatible = legacy == before or bool(
        compatible_history_changes(expected, {jobs.name: legacy})
    )
    return (CompatibleServiceChange(jobs.name, before, after),) if compatible else ()
