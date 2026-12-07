"""Exact record-owner proofs for compatible storage changes on reinstall."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, cast

from mp_crm.orm.deployment_state import CompatibleServiceChange

if TYPE_CHECKING:
    from collections.abc import Mapping

type ContractValue = (
    str
    | bool
    | int
    | list[ContractValue]
    | dict[str, ContractValue]
    | tuple[ContractValue, ...]
    | None
)
type IdentityContract = tuple[
    list[ContractValue],
    dict[str, ContractValue],
    list[ContractValue],
    list[ContractValue],
    list[ContractValue],
    list[ContractValue],
]

_LEGACY: IdentityContract = (
    [
        ("id", "UUID", False, None),
        ("object_id", "UUID", False, None),
        ("version", "INTEGER", False, None),
        ("created_at", "TIMESTAMP", False, None),
        ("updated_at", "TIMESTAMP", False, None),
        ("deleted_at", "TIMESTAMP", True, None),
        ("created_by_user_id", "UUID", True, None),
        ("updated_by_user_id", "UUID", True, None),
    ],
    {
        "constrained_columns": ["id"],
        "name": "record_identity_pkey",
        "comment": None,
        "dialect_options": {"postgresql_include": []},
    },
    [
        {
            "name": "record_identity_object_id_fkey",
            "constrained_columns": ["object_id"],
            "referred_schema": None,
            "referred_table": "mp_registry_object",
            "referred_columns": ["id"],
            "options": {},
            "comment": None,
        }
    ],
    [
        {
            "column_names": ["object_id", "id"],
            "name": "uq_record_identity_object_id_id",
            "comment": None,
            "dialect_options": {
                "postgresql_include": [],
                "postgresql_nulls_not_distinct": False,
            },
        }
    ],
    [],
    [
        {
            "name": "ix_record_identity_active_order",
            "unique": False,
            "column_names": ["object_id", "created_at", "id"],
            "include_columns": [],
            "dialect_options": {
                "postgresql_where": "(deleted_at IS NULL)",
                "postgresql_include": [],
            },
        },
        {
            "name": "uq_record_identity_object_id_id",
            "unique": True,
            "column_names": ["object_id", "id"],
            "duplicates_constraint": "uq_record_identity_object_id_id",
            "include_columns": [],
            "dialect_options": {"postgresql_include": []},
        },
    ],
)
_TRASH_INDEX: dict[str, ContractValue] = {
    "name": "ix_record_identity_trash_expiry",
    "unique": False,
    "column_names": ["deleted_at", "id"],
    "include_columns": [],
    "dialect_options": {
        "postgresql_where": "(deleted_at IS NOT NULL)",
        "postgresql_include": [],
    },
}
_GENERATED_FILL_INDEX: dict[str, ContractValue] = {
    "name": "ix_record_identity_generated_fill_order",
    "unique": False,
    "column_names": ["object_id", "created_at", "id"],
    "include_columns": [],
    "dialect_options": {"postgresql_include": []},
}
_WITH_TRASH_INDEXES: list[ContractValue] = [_LEGACY[5][0], _TRASH_INDEX, _LEGACY[5][1]]
_CURRENT_INDEXES: list[ContractValue] = [
    _LEGACY[5][0],
    _GENERATED_FILL_INDEX,
    _TRASH_INDEX,
    _LEGACY[5][1],
]
_WITH_TRASH: IdentityContract = (*_LEGACY[:5], _WITH_TRASH_INDEXES)
_CURRENT: IdentityContract = (*_LEGACY[:5], _CURRENT_INDEXES)


def _record_identity_index_changes(
    expected: Mapping[str, str], current: Mapping[str, str]
) -> tuple[CompatibleServiceChange, ...]:
    """Allow only the known additive index changes, retaining immutable receipts."""
    before, after = expected.get("record_identity"), current.get("record_identity")
    if before is None or after is None:
        return ()
    try:
        installed, upgraded = ast.literal_eval(before), ast.literal_eval(after)
    except ValueError, SyntaxError:
        return ()
    valid = (installed == _LEGACY and upgraded == _WITH_TRASH) or (
        installed in (_LEGACY, _WITH_TRASH) and upgraded == _CURRENT
    )
    return (CompatibleServiceChange("record_identity", before, after),) if valid else ()


def _board_defaults_change(
    expected: Mapping[str, str], current: Mapping[str, str]
) -> tuple[CompatibleServiceChange, ...]:
    table = "mp_task_board_list"
    before, after = expected.get(table), current.get(table)
    if before is None or after is None or before == after:
        return ()
    try:
        raw: object = ast.literal_eval(before)
    except ValueError, SyntaxError:
        return ()
    if not isinstance(raw, tuple):
        return ()
    parts = cast("tuple[object, ...]", raw)
    if len(parts) != len(_LEGACY) or not isinstance(parts[0], list):
        return ()
    columns = cast("list[object]", parts[0])
    expected_columns: list[tuple[str, str, bool, str | None]] = [
        ("list_id", "UUID", False, None),
        ("revision", "INTEGER", False, None),
        ("allowed_type_ids", "ARRAY", True, None),
        ("resource_ids", "ARRAY", True, None),
        ("record_owner", "UUID", True, None),
        ("crm_owner", "UUID", True, None),
    ]
    child_column = ("default_child_type_id", "VARCHAR(63)", True, None)
    crm_column = ("crm_options", "JSONB", True, None)
    evolution = [
        child_column,
        crm_column,
        ("auto_schedule_parents", "BOOLEAN", False, "false"),
    ]
    # Only known additive migrations, with the installed prefix left intact.
    installed = next(
        (n for n, col in enumerate(evolution) if col not in columns), len(evolution)
    )
    expected_columns.extend(evolution[:installed])
    additions = evolution[installed:]
    if len(columns) != len(expected_columns) or any(
        c not in columns for c in expected_columns
    ):
        return ()
    upgraded = repr(([*columns, *additions], *parts[1:]))
    return (CompatibleServiceChange(table, before, after),) if upgraded == after else ()


def compatible_record_storage_changes(
    expected: Mapping[str, str], current: Mapping[str, str]
) -> tuple[CompatibleServiceChange, ...]:
    return (
        *_record_identity_index_changes(expected, current),
        *_board_defaults_change(expected, current),
    )
