"""Read-only admission of a binary against the owner-installed release contract."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import inspect, select
from sqlalchemy.exc import SQLAlchemyError

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.deployment_state import (
    CONTRACTS,
    FORMAT_VERSION,
    STATE,
)
from mp_crm.orm.factory_schema import factory_schema_table, read_factory_digest
from mp_crm.records.errors import DefinitionError

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection


async def verify_deployment_runtime(
    connection: AsyncConnection, version: str, factory_digest: str
) -> None:
    """Reject an incompatible start without creating or repairing database state."""
    try:
        await _verify_contract(connection, version, factory_digest)
    except (SQLAlchemyError, DefinitionError):
        message = "Cannot read a valid installed deployment compatibility contract"
        raise IdentitySchemaError(message) from None


async def _verify_contract(
    connection: AsyncConnection, version: str, factory_digest: str
) -> None:
    tables = set(
        await connection.run_sync(lambda sync: inspect(sync).get_table_names())
    )
    required = {STATE.name, CONTRACTS.name, factory_schema_table.name}
    if not required <= tables:
        message = "Missing installed deployment compatibility contract"
        raise IdentitySchemaError(message)

    states = (await connection.execute(select(STATE))).mappings().all()
    if len(states) != 1 or states[0]["singleton"] is not True:
        message = "Invalid active deployment compatibility contract"
        raise IdentitySchemaError(message)
    state = states[0]
    if state["format_version"] != FORMAT_VERSION:
        message = "Unknown active deployment contract format"
        raise IdentitySchemaError(message)
    if state["version"] != version or state["factory_digest"] != factory_digest:
        message = "Installed deployment does not match this binary and factory schema"
        raise IdentitySchemaError(message)

    contracts = (
        (
            await connection.execute(
                select(CONTRACTS).where(CONTRACTS.c.version == version)
            )
        )
        .mappings()
        .all()
    )
    if len(contracts) != 1 or contracts[0]["format_version"] != FORMAT_VERSION:
        message = "Missing or unsupported target release compatibility contract"
        raise IdentitySchemaError(message)
    if contracts[0]["factory_digest"] != factory_digest:
        message = "Target release factory schema contract disagrees"
        raise IdentitySchemaError(message)
    if await read_factory_digest(connection) != factory_digest:
        message = "Installed factory schema does not match this binary"
        raise IdentitySchemaError(message)
