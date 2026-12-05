"""Owner-written release contracts and the currently active code/schema version."""

from __future__ import annotations

import ast
import re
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
    inspect,
    select,
    update,
)
from sqlalchemy.dialects.postgresql import JSONB, insert

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.identity.errors import IdentitySchemaError

if TYPE_CHECKING:
    from collections.abc import Mapping

    from sqlalchemy.ext.asyncio import AsyncConnection

FORMAT_VERSION = 2
_METADATA = MetaData()
_SERVICE_PARTS = 6
_SQL_STRING = r"'(?:[^']|'')*'"
_TEXT_ITEM = rf"{_SQL_STRING}(?:::(?:character varying|text))*"
_TEXT_ARRAY = re.compile(
    rf"ARRAY\[\s*(?P<items>{_TEXT_ITEM}(?:\s*,\s*{_TEXT_ITEM})*)\s*\]"
    r"(?:::text\[\])?"
)


def canonical_index_definition(
    index: Mapping[str, object],
) -> dict[str, object]:
    """Preserve format-2 signatures across PostgreSQL index reflection versions."""
    result = dict(index)
    options = result.get("dialect_options")
    if not is_string_object(options):
        return result

    included = options.get("postgresql_include")
    if not is_object_array(included) or not all(
        isinstance(name, str) for name in included
    ):
        return result

    # SQLAlchemy 2.1 removed the redundant top-level include_columns
    # field. Preserve the established contract, including its key order.
    # Conflicting aliases must remain distinguishable from valid indexes.
    if "include_columns" in result and result["include_columns"] != included:
        return result

    canonical: dict[str, object] = {}
    for key, value in result.items():
        if key == "include_columns":
            continue
        if key == "dialect_options":
            canonical["include_columns"] = included
        canonical[key] = value
    return canonical


def canonical_service_definition(definition: str) -> str:
    """Keep literal text-array casts stable across PostgreSQL dump/reparse.

    Only unbounded varchar/text casts on string literals are equivalent here.
    Column casts, bounded types, expressions and constraint values remain exact.
    The same interpretation applies to already stored format-1 contracts.
    """
    try:
        parsed: object = ast.literal_eval(definition)
    except (ValueError, SyntaxError) as error:
        message = "Invalid installed service schema definition"
        raise IdentitySchemaError(message) from error
    if not isinstance(parsed, tuple):
        message = "Invalid installed service schema definition"
        raise IdentitySchemaError(message)
    parts = cast("tuple[object, ...]", parsed)
    if len(parts) != _SERVICE_PARTS:
        message = "Invalid installed service schema definition"
        raise IdentitySchemaError(message)
    if not isinstance(parts[4], list):
        message = "Invalid installed service constraint definitions"
        raise IdentitySchemaError(message)
    checks: list[dict[str, object]] = []
    for check in cast("list[object]", parts[4]):
        if not is_string_object(check) or not isinstance(check.get("sqltext"), str):
            message = "Invalid installed service constraint definition"
            raise IdentitySchemaError(message)
        sql = cast("str", check["sqltext"])
        checks.append(
            {
                **check,
                "sqltext": _TEXT_ARRAY.sub(
                    lambda match: (
                        "ARRAY["
                        + ", ".join(re.findall(_SQL_STRING, match["items"]))
                        + "]"
                    ),
                    sql,
                ),
            }
        )
    raw_indexes = parts[5]
    if not is_object_array(raw_indexes):
        message = "Invalid installed service index definitions"
        raise IdentitySchemaError(message)
    indexes: list[dict[str, object]] = []
    for index in raw_indexes:
        if not is_string_object(index):
            message = "Invalid installed service index definition"
            raise IdentitySchemaError(message)
        indexes.append(canonical_index_definition(index))
    return repr((*parts[:4], checks, indexes))


CONTRACTS = Table(
    "mp_deployment_contract",
    _METADATA,
    Column("version", String(40), primary_key=True),
    Column("format_version", Integer, nullable=False),
    Column("factory_digest", String(64), nullable=False),
    Column("service_contract", JSONB, nullable=False),
    CheckConstraint("format_version > 0", name="ck_deployment_contract_format"),
)
STATE = Table(
    "mp_deployment_state",
    _METADATA,
    Column("singleton", Boolean, primary_key=True),
    Column("format_version", Integer, nullable=False),
    Column("version", String(40), nullable=False),
    Column("factory_digest", String(64), nullable=False),
    CheckConstraint("singleton", name="ck_deployment_state_singleton"),
    CheckConstraint("format_version > 0", name="ck_deployment_state_format"),
)


@dataclass(frozen=True)
class DeploymentState:
    version: str
    factory_digest: str


@dataclass(frozen=True)
class DeploymentContract:
    version: str
    factory_digest: str
    service_contract: dict[str, str]


@dataclass(frozen=True)
class CompatibleServiceChange:
    """An explicit schema owner's exact old/new pair, never a rollback policy."""

    table: str
    before: str
    after: str


async def active_deployment(connection: AsyncConnection) -> DeploymentState | None:
    names = set(await connection.run_sync(lambda sync: inspect(sync).get_table_names()))
    present = names & {STATE.name, CONTRACTS.name}
    if not present:
        return None
    if present != {STATE.name, CONTRACTS.name}:
        message = "Partial deployment compatibility contract"
        raise IdentitySchemaError(message)
    rows = (await connection.execute(select(STATE))).all()
    if not rows:
        message = "Missing active deployment compatibility contract"
        raise IdentitySchemaError(message)
    if len(rows) != 1 or rows[0].format_version != FORMAT_VERSION:
        message = "Unsupported deployment contract format; restore a compatible backup"
        raise IdentitySchemaError(message)
    row = rows[0]
    if row.singleton is not True or not isinstance(row.version, str):
        message = "Invalid active deployment version"
        raise IdentitySchemaError(message)
    if not isinstance(row.factory_digest, str):
        message = "Invalid active factory schema digest"
        raise IdentitySchemaError(message)
    return DeploymentState(row.version, row.factory_digest)


async def release_contract(
    connection: AsyncConnection, version: str
) -> DeploymentContract:
    row = (
        await connection.execute(
            select(CONTRACTS).where(CONTRACTS.c.version == version)
        )
    ).one_or_none()
    if row is None or row.format_version != FORMAT_VERSION:
        message = "Target release has no supported installed compatibility contract"
        raise IdentitySchemaError(message)
    contract: object = row.service_contract
    if (
        not isinstance(row.factory_digest, str)
        or not is_string_object(contract)
        or any(not isinstance(value, str) for value in contract.values())
    ):
        message = "Invalid installed service schema contract"
        raise IdentitySchemaError(message)
    return DeploymentContract(
        version,
        row.factory_digest,
        {
            key: canonical_service_definition(value)
            for key, value in contract.items()
            if isinstance(value, str)
        },
    )


async def record_deployment(  # noqa: PLR0913 - explicit transaction and owner proof.
    connection: AsyncConnection,
    version: str,
    factory_digest: str,
    service_contract: dict[str, str],
    *,
    immutable: bool,
    compatible_service_changes: tuple[CompatibleServiceChange, ...] = (),
    refresh_local_factory: bool = False,
) -> None:
    """Stamp only after every schema owner and factory reconciliation succeeded."""
    await connection.run_sync(_METADATA.create_all)
    existing = (
        await connection.execute(
            select(CONTRACTS).where(CONTRACTS.c.version == version)
        )
    ).one_or_none()
    if existing is not None and immutable:
        expected = await release_contract(connection, version)
        if expected.factory_digest != factory_digest and not refresh_local_factory:
            message = "A published version cannot replace its factory schema contract"
            raise IdentitySchemaError(message)
        checked = dict(service_contract)
        for change in compatible_service_changes:
            if (
                expected.service_contract.get(change.table) == change.before
                and service_contract.get(change.table) == change.after
            ):
                checked[change.table] = change.before
        verify_service_compatibility(expected, checked)
        if expected.factory_digest != factory_digest:
            await connection.execute(
                update(CONTRACTS)
                .where(CONTRACTS.c.version == version)
                .values(factory_digest=factory_digest)
            )
    values = {
        "version": version,
        "format_version": FORMAT_VERSION,
        "factory_digest": factory_digest,
        "service_contract": service_contract,
    }
    statement = insert(CONTRACTS).values(**values)
    if existing is None or not immutable:
        await connection.execute(
            statement.on_conflict_do_update(
                index_elements=[CONTRACTS.c.version], set_=values
            )
        )
    await activate_deployment(connection, version, factory_digest)


async def activate_deployment(
    connection: AsyncConnection, version: str, factory_digest: str
) -> None:
    """Switch the active projection while retaining every historical contract."""
    active = {
        "singleton": True,
        "format_version": FORMAT_VERSION,
        "version": version,
        "factory_digest": factory_digest,
    }
    state = insert(STATE).values(**active)
    await connection.execute(
        state.on_conflict_do_update(index_elements=[STATE.c.singleton], set_=active)
    )


def owner_service_contract(physical: dict[str, str]) -> dict[str, str]:
    """Factory records evolve through SchemaApplier; service storage has owners."""
    return {
        name: definition
        for name, definition in physical.items()
        if name not in {STATE.name, CONTRACTS.name}
        and (not name.startswith(("record_", "rel_")) or name == "record_identity")
    }


def verify_service_compatibility(
    expected: DeploymentContract, physical: dict[str, str]
) -> None:
    """Additional service tables are harmless; changed required contracts are not."""
    current = owner_service_contract(physical)
    incompatible = sorted(
        name
        for name, definition in expected.service_contract.items()
        if current.get(name) != definition
    )
    if incompatible:
        message = (
            "Rollback requires a matching snapshot or an explicit compatible owner "
            "migration for service tables: " + ", ".join(incompatible)
        )
        raise IdentitySchemaError(message)
