"""Exact owner proofs for additive execution storage upgrades on reinstall."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, cast

from mp_crm.orm.deployment_state import (
    CompatibleServiceChange,
    canonical_index_definition,
)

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

_REPLAY_COLUMNS: list[ContractValue] = [
    ("actor_id", "UUID", False, None),
    ("operation", "VARCHAR(96)", False, None),
    ("idempotency_key", "VARCHAR(128)", False, None),
    ("request_hash", "VARCHAR(64)", False, None),
    ("response_json", "TEXT", False, None),
    ("created_at", "TIMESTAMP", False, "clock_timestamp()"),
]
_EXPIRY_COLUMN = ("expires_at", "TIMESTAMP", False, None)
_REPLAY_V5: tuple[ContractValue, ...] = (
    _REPLAY_COLUMNS,
    {
        "constrained_columns": ["actor_id", "operation", "idempotency_key"],
        "name": "mp_command_replay_pkey",
        "comment": None,
        "dialect_options": {"postgresql_include": []},
    },
    [],
    [],
    [],
    [],
)
_REPLAY_V6: tuple[ContractValue, ...] = (
    [*_REPLAY_COLUMNS, _EXPIRY_COLUMN],
    *_REPLAY_V5[1:5],
    [
        {
            "name": "mp_command_replay_expiry",
            "unique": False,
            "column_names": ["expires_at"],
            "include_columns": [],
            "dialect_options": {"postgresql_include": []},
        }
    ],
)
_ATTEMPT_COLUMNS: list[ContractValue] = [
    ("job_id", "UUID", False, None),
    ("epoch", "INTEGER", False, None),
    ("worker_id", "UUID", False, None),
    ("started_at", "TIMESTAMP", False, None),
    ("ended_at", "TIMESTAMP", True, None),
    ("outcome", "VARCHAR(32)", False, None),
    ("failure_code", "VARCHAR(32)", True, None),
]
_ATTEMPT_V4: tuple[ContractValue, ...] = (
    _ATTEMPT_COLUMNS,
    {
        "constrained_columns": ["job_id", "epoch"],
        "name": "mp_job_attempt_pkey",
        "comment": None,
        "dialect_options": {"postgresql_include": []},
    },
    [
        {
            "name": "mp_job_attempt_job_id_fkey",
            "constrained_columns": ["job_id"],
            "referred_schema": None,
            "referred_table": "mp_durable_job",
            "referred_columns": ["id"],
            "options": {},
            "comment": None,
        }
    ],
    [],
    [{"name": "mp_attempt_epoch", "sqltext": "epoch > 0", "comment": None}],
    [],
)
_ATTEMPT_V5: tuple[ContractValue, ...] = (
    [*_ATTEMPT_COLUMNS, ("failure_message", "TEXT", True, None)],
    *_ATTEMPT_V4[1:],
)
_RETENTION_PROOF_INDEX: dict[str, ContractValue] = {
    "name": "mp_audit_retention_proof",
    "unique": False,
    "column_names": ["object_key", "record_id", None, None, None],
    "expressions": [
        "object_key",
        "record_id",
        "(context_json::jsonb ->> 'correlationId'::text)",
        "(details_json::jsonb ->> 'relationId'::text)",
        "(details_json::jsonb ->> 'targetId'::text)",
    ],
    "include_columns": [],
    "dialect_options": {
        "postgresql_where": "((event_type)::text = 'relation.unlink'::text)",
        "postgresql_include": [],
    },
}

_RUNTIME_COLUMNS: list[ContractValue] = [
    ("singleton", "BOOLEAN", False, None),
    ("generation", "BIGINT", False, None),
    ("ready_at", "TIMESTAMP", False, None),
]
_RUNTIME_CHECKS: list[ContractValue] = [
    {"name": "mp_runtime_generation", "sqltext": "generation > 0", "comment": None},
    {"name": "mp_runtime_singleton", "sqltext": "singleton = true", "comment": None},
]
_RUNTIME_V8: tuple[ContractValue, ...] = (
    _RUNTIME_COLUMNS,
    {
        "constrained_columns": ["singleton"],
        "name": "mp_execution_runtime_pkey",
        "comment": None,
        "dialect_options": {"postgresql_include": []},
    },
    [],
    [],
    _RUNTIME_CHECKS,
    [],
)
_RUNTIME_V9: tuple[ContractValue, ...] = (
    [
        *_RUNTIME_COLUMNS,
        ("worker_generation", "BIGINT", True, None),
        ("worker_ready_at", "TIMESTAMP", True, None),
    ],
    *_RUNTIME_V8[1:4],
    [
        *_RUNTIME_CHECKS,
        {
            "name": "mp_runtime_worker_clock",
            "sqltext": "(worker_generation IS NULL) = (worker_ready_at IS NULL)",
            "comment": None,
        },
        {
            "name": "mp_runtime_worker_generation",
            "sqltext": "worker_generation > 0",
            "comment": None,
        },
    ],
    [],
)


def _only_retention_index(before: str, after: str) -> bool:
    try:
        old: object = ast.literal_eval(before)
        new: object = ast.literal_eval(after)
    except ValueError, SyntaxError:
        return False
    if not isinstance(old, tuple) or not isinstance(new, tuple):
        return False
    previous = cast("tuple[object, ...]", old)
    current = cast("tuple[object, ...]", new)
    if (
        len(previous) != 6  # noqa: PLR2004 - storage_contract's six physical parts
        or len(current) != len(previous)
        or previous[:5] != current[:5]
        or not isinstance(previous[5], list)
        or not isinstance(current[5], list)
    ):
        return False
    indexes = cast("list[object]", current[5]).copy()
    if _RETENTION_PROOF_INDEX not in indexes:
        return False
    indexes.remove(_RETENTION_PROOF_INDEX)
    return indexes == previous[5]


def is_retention_proof_index(index: Mapping[str, object]) -> bool:
    return canonical_index_definition(index) == _RETENTION_PROOF_INDEX


def _matches(raw: str, known: object) -> bool:
    try:
        return ast.literal_eval(raw) == known
    except ValueError, SyntaxError:
        return False


def compatible_execution_changes(
    expected: Mapping[str, str], current: Mapping[str, str]
) -> tuple[CompatibleServiceChange, ...]:
    """Accept exact additive owner changes, never unrelated physical drift.

    Historic deployment receipts remain immutable. Repeated installs prove the
    same exact pair again; rollback deliberately does not consume this proof.
    """
    result: list[CompatibleServiceChange] = []
    for table, legacy, upgraded in (
        ("mp_command_replay", _REPLAY_V5, _REPLAY_V6),
        ("mp_job_attempt", _ATTEMPT_V4, _ATTEMPT_V5),
        ("mp_execution_runtime", _RUNTIME_V8, _RUNTIME_V9),
    ):
        before, after = expected.get(table), current.get(table)
        if (
            before is not None
            and after is not None
            and _matches(before, legacy)
            and _matches(after, upgraded)
        ):
            result.append(CompatibleServiceChange(table, before, after))
    before, after = expected.get("mp_audit_entry"), current.get("mp_audit_entry")
    if (
        before is not None
        and after is not None
        and _only_retention_index(before, after)
    ):
        result.append(CompatibleServiceChange("mp_audit_entry", before, after))
    return tuple(result)
