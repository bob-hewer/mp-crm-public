"""Transaction-owned raw rows whose identity lock is already held by this session."""

from copy import deepcopy
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING
from uuid import UUID

from sqlalchemy import Table, event
from sqlalchemy.orm import ORMExecuteState, Session, SessionTransaction

from mp_crm.orm.transaction_info import set_transaction_info
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.naming import physical_table_name
from mp_crm.records.storage import identity_table

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

_KEY = "mp_crm_locked_record_snapshots"


@dataclass
class _LockedRecords:
    rows: dict[UUID, tuple[ObjectDefinition, RecordResult]] = field(
        default_factory=dict[UUID, tuple[ObjectDefinition, RecordResult]]
    )
    tables: set[str] = field(default_factory=lambda: {identity_table.name})


def remember(
    session: "AsyncSession", definition: ObjectDefinition, row: RecordResult
) -> None:
    if definition.persistence != "physical":
        return
    snapshots = session.info.get(_KEY)
    if not isinstance(snapshots, _LockedRecords):
        snapshots = _LockedRecords()
        set_transaction_info(session, _KEY, snapshots)
    snapshots.rows[row.id] = (definition, replace(row, values=deepcopy(row.values)))
    snapshots.tables.add(physical_table_name(definition))


def recall(
    session: "AsyncSession", definition: ObjectDefinition, record_id: UUID
) -> RecordResult | None:
    snapshots = session.info.get(_KEY)
    if not isinstance(snapshots, _LockedRecords):
        return None
    stored = snapshots.rows.get(record_id)
    if stored is None or stored[0] is not definition:
        return None
    return replace(stored[1], values=deepcopy(stored[1].values))


@event.listens_for(Session, "do_orm_execute")
def _before_write(state: ORMExecuteState) -> None:
    snapshots = state.session.info.get(_KEY)
    if (
        state.is_select
        or state.execution_options.get("mp_crm_preserves_record_rows") is True
        or not isinstance(snapshots, _LockedRecords)
    ):
        return
    table = getattr(state.statement, "table", None)
    if not isinstance(table, Table) or table.name in snapshots.tables:
        # Includes Core UPDATE/DELETE and unclassified textual SQL. An identity
        # change or any stored value write invalidates proofs before execution.
        snapshots.rows.clear()


@event.listens_for(Session, "after_soft_rollback")
def _after_rollback(session: Session, _transaction: SessionTransaction) -> None:
    session.info.pop(_KEY, None)
