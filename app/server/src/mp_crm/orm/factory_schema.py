"""Deployment-owned receipt for the installed packaged factory definitions."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING, cast

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    Integer,
    MetaData,
    String,
    Table,
    Text,
    select,
)
from sqlalchemy.dialects.postgresql import insert

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import fail_definition
from mp_crm.records.factory_reconciliation import (
    FactorySchemaOperation,
    FactorySchemaResult,
)
from mp_crm.records.schema_plan import source_digest

if TYPE_CHECKING:
    from collections.abc import Sequence

    from sqlalchemy import Connection
    from sqlalchemy.engine import RowMapping
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.records.models import ObjectDefinition

__all__ = [
    "FACTORY_METADATA",
    "FactoryBaseline",
    "FactorySchemaOperation",
    "FactorySchemaResult",
    "factory_digest",
    "factory_schema_table",
    "load_factory_baseline",
    "load_factory_baseline_sync",
    "read_factory_digest",
    "store_factory_baseline",
]

FACTORY_METADATA = MetaData()
factory_schema_table = Table(
    "mp_factory_schema",
    FACTORY_METADATA,
    Column("singleton", Boolean, primary_key=True),
    Column("format_version", Integer, nullable=False),
    Column("factory_digest", String(64), nullable=False),
    Column("snapshot", Text, nullable=False),
    Column("snapshot_digest", String(64), nullable=False),
    CheckConstraint("singleton = true", name="ck_factory_schema_singleton"),
    CheckConstraint("format_version = 1", name="ck_factory_schema_format"),
)


@dataclass(frozen=True, slots=True)
class FactoryBaseline:
    definitions: tuple[ObjectDefinition, ...]
    retired: tuple[ObjectDefinition, ...]
    digest: str


def factory_digest(definitions: Sequence[ObjectDefinition]) -> str:
    """Canonical packaged source proof, independent of applied UUIDs."""
    return source_digest(definitions)


def _canonical(definitions: Sequence[ObjectDefinition]) -> list[object]:
    return [
        json.loads(item.snapshot)
        for item in sorted(definitions, key=lambda item: item.key)
    ]


def _definitions(raw: object) -> tuple[ObjectDefinition, ...]:
    if not isinstance(raw, list):
        fail_definition("Invalid installed factory baseline definitions")
    definitions = tuple(parse_definition(item) for item in cast("list[object]", raw))
    if len({item.key for item in definitions}) != len(definitions):
        fail_definition("Invalid installed factory baseline ownership")
    return definitions


def _decode_baseline(rows: Sequence[RowMapping]) -> FactoryBaseline | None:
    if not rows:
        return None
    if len(rows) != 1:
        fail_definition("Invalid installed factory baseline row count")
    row = rows[0]
    snapshot = row["snapshot"]
    if (
        row["singleton"] is not True
        or row["format_version"] != 1
        or not isinstance(snapshot, str)
        or hashlib.sha256(snapshot.encode()).hexdigest() != row["snapshot_digest"]
    ):
        fail_definition("Invalid installed factory baseline receipt")
    try:
        raw = cast("object", json.loads(snapshot))
    except (ValueError, TypeError, RecursionError):
        fail_definition("Invalid installed factory baseline JSON")
    if not is_string_object(raw) or set(raw) != {"definitions", "retired"}:
        fail_definition("Invalid installed factory baseline payload")
    definitions = _definitions(raw["definitions"])
    retired = _definitions(raw["retired"])
    digest = factory_digest(definitions)
    if row["factory_digest"] != digest:
        fail_definition("Installed factory baseline digest disagrees with source")
    return FactoryBaseline(definitions, retired, digest)


async def load_factory_baseline(connection: AsyncConnection) -> FactoryBaseline | None:
    """Read only: callers explicitly install the table in their owner transaction."""
    rows = (await connection.execute(select(factory_schema_table))).mappings().all()
    return _decode_baseline(rows)


def load_factory_baseline_sync(connection: Connection) -> FactoryBaseline | None:
    rows = connection.execute(select(factory_schema_table)).mappings().all()
    return _decode_baseline(rows)


async def read_factory_digest(connection: AsyncConnection) -> str | None:
    baseline = await load_factory_baseline(connection)
    return None if baseline is None else baseline.digest


async def store_factory_baseline(
    connection: AsyncConnection,
    definitions: Sequence[ObjectDefinition],
    retired: Sequence[ObjectDefinition],
) -> None:
    snapshot = json.dumps(
        {"definitions": _canonical(definitions), "retired": _canonical(retired)},
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
    )
    values = {
        "singleton": True,
        "format_version": 1,
        "factory_digest": factory_digest(definitions),
        "snapshot": snapshot,
        "snapshot_digest": hashlib.sha256(snapshot.encode()).hexdigest(),
    }
    statement = insert(factory_schema_table).values(**values)
    await connection.execute(
        statement.on_conflict_do_update(
            index_elements=[factory_schema_table.c.singleton],
            set_=values,
        )
    )
