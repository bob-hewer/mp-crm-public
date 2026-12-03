"""Read authoritative cache fences in the already-required IAM lock statement.

The caller must acquire CALCULATION_LOCK in a preceding SQL statement. Reading
markers in the statement that waits for that first fence would use its older
READ COMMITTED snapshot. Prepared marker tables are stable runtime schema;
publication and policy writers change their values under the calculation fence.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import (
    BigInteger,
    Boolean,
    Integer,
    String,
    func,
    inspect,
    select,
    table,
)

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.orm.access.operation_state import ACCESS_GENERATION_KEY
from mp_crm.orm.access.tables import ACCESS_SCHEMA_REVISION
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.identity.tables import ADMINISTRATION_LOCK
from mp_crm.orm.transaction_info import set_transaction_info
from mp_crm.records.storage import publication_table

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, Engine
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, AsyncSession

    from mp_crm.records.models import AppliedPublicationStamp
    from mp_crm.records.registry import Registry

_PROOF_KEY = "mp_crm_runtime_cache_proof"
_ACCESS_MARKER = table("mp_access_schema")


@dataclass(frozen=True, slots=True)
class CacheProof:
    metadata_stamp: AppliedPublicationStamp
    policy_revision: int
    access_schema_revision: int


@dataclass(frozen=True, slots=True)
class _Snapshot:
    proof: CacheProof
    transaction: object
    nested_transaction: object
    connection: AsyncConnection
    registry: Registry
    schema_generation: object
    session_generation: object
    connection_generation: object


def current_cache_proof(session: AsyncSession) -> CacheProof | None:
    """Reuse only inside the exact unchanged authoritative transaction state."""
    snapshot = session.info.get(_PROOF_KEY)
    if not isinstance(snapshot, _Snapshot):
        return None
    connection = snapshot.connection
    if (
        snapshot.transaction is not session.sync_session.get_transaction()
        or snapshot.nested_transaction
        is not session.sync_session.get_nested_transaction()
        or connection.closed
        or connection.invalidated
        or snapshot.schema_generation is not snapshot.registry.generation(connection)
        or snapshot.session_generation is not session.info.get(ACCESS_GENERATION_KEY)
        or snapshot.connection_generation
        is not connection.info.get(ACCESS_GENERATION_KEY)
    ):
        return None
    return snapshot.proof


def _compatible_markers(connection: Connection) -> bool:
    inspector = inspect(connection)
    expected = {
        publication_table.name: {
            "singleton": Boolean,
            "format_version": Integer,
            "generation": BigInteger,
            "source_revision": String,
            "identity_revision": String,
        },
        _ACCESS_MARKER.name: {
            "singleton": Boolean,
            "schema_revision": Integer,
            "policy_revision": BigInteger,
        },
    }
    for name, columns in expected.items():
        if not inspector.has_table(name):
            return False
        actual = {item["name"]: item for item in inspector.get_columns(name)}
        if set(actual) != set(columns) or any(
            not isinstance(actual[key]["type"], kind) or actual[key]["nullable"]
            for key, kind in columns.items()
        ):
            return False
    return True


class RuntimeCacheProof:
    """APP-owned preparation; no record, actor or transaction data retained here."""

    def __init__(self, registry: Registry) -> None:
        self._registry = registry
        self._engine: Engine | None = None

    async def prepare(self, engine: AsyncEngine) -> None:
        self._engine = None
        async with engine.begin() as connection:
            await lock_calculations(connection, shared=True)
            compatible = await connection.run_sync(_compatible_markers)
        if compatible:
            self._engine = engine.sync_engine

    async def lock_administration(self, session: AsyncSession, *, shared: bool) -> None:
        """Acquire IAM after CALC; capture proof without an additional round trip."""
        lock = (
            func.pg_advisory_xact_lock_shared if shared else func.pg_advisory_xact_lock
        )
        session.info.pop(_PROOF_KEY, None)
        if self._engine is None or session.get_bind().engine is not self._engine:
            await session.execute(select(lock(ADMINISTRATION_LOCK)))
            return
        statement = select(
            lock(ADMINISTRATION_LOCK),
            select(
                func.json_agg(func.row_to_json(publication_table.table_valued()))
            ).scalar_subquery(),
            select(
                func.json_agg(func.row_to_json(_ACCESS_MARKER.table_valued()))
            ).scalar_subquery(),
        )
        row = (await session.execute(statement)).one()
        metadata_rows: object = row[1]
        policy_rows: object = row[2]
        if not is_object_array(metadata_rows) or not is_object_array(policy_rows):
            return
        stamp = self._registry.publication_stamp_from_rows(metadata_rows)
        if stamp is None or len(policy_rows) != 1:
            return
        policy: object = policy_rows[0]
        if not is_string_object(policy) or set(policy) != {
            "singleton",
            "policy_revision",
            "schema_revision",
        }:
            return
        revision: object = policy["policy_revision"]
        schema: object = policy["schema_revision"]
        if (
            policy["singleton"] is not True
            or type(revision) is not int
            or revision < 1
            or type(schema) is not int
            or schema != ACCESS_SCHEMA_REVISION
        ):
            return
        connection = await session.connection()
        set_transaction_info(
            session,
            _PROOF_KEY,
            _Snapshot(
                CacheProof(stamp, revision, schema),
                session.sync_session.get_transaction(),
                session.sync_session.get_nested_transaction(),
                connection,
                self._registry,
                self._registry.generation(connection),
                session.info.get(ACCESS_GENERATION_KEY),
                connection.info.get(ACCESS_GENERATION_KEY),
            ),
        )
