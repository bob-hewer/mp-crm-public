"""Transaction-owned lookup checkpoints; values remain in their typed columns."""

from uuid import UUID

from sqlalchemy import Boolean, Column, ForeignKey, String, Table, Uuid, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.calculations.lookup_state import LookupState
from mp_crm.records.models import FieldDefinition
from mp_crm.records.storage import SYSTEM_METADATA
from mp_crm.relations.models import RecordReference

lookup_states = Table(
    "mp_calculation_lookup_state",
    SYSTEM_METADATA,
    Column(
        "record_id",
        Uuid[UUID],
        ForeignKey("record_identity.id", ondelete="CASCADE"),
        primary_key=True,
    ),
    Column(
        "field_id",
        Uuid[UUID],
        ForeignKey("mp_registry_field.id", ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("mode", String(32), nullable=False),
    Column("path", String(256), nullable=False),
    Column("fingerprint", String(64), nullable=False),
    Column("copied", Boolean, nullable=False),
)


class LookupStates:
    def __init__(self, executor: AsyncSession | AsyncConnection) -> None:
        self._executor = executor
        self._cache: dict[UUID, dict[UUID, LookupState]] = {}

    async def prime(self, references: frozenset[RecordReference]) -> None:
        ids = {item.record_id for item in references} - self._cache.keys()
        if not ids:
            return
        self._cache.update({item: {} for item in ids})
        rows = (
            await self._executor.execute(
                select(lookup_states).where(lookup_states.c.record_id.in_(ids))
            )
        ).mappings()
        for row in rows:
            self._cache[row["record_id"]][row["field_id"]] = LookupState(
                row["mode"], row["path"], row["fingerprint"], row["copied"]
            )

    async def load(
        self, reference: RecordReference, field: FieldDefinition
    ) -> LookupState | None:
        await self.prime(frozenset({reference}))
        return self._cache[reference.record_id].get(field.id)

    async def save(
        self, states: dict[tuple[RecordReference, UUID], LookupState]
    ) -> None:
        if not states:
            return
        statement = insert(lookup_states).values(
            [
                {
                    "record_id": reference.record_id,
                    "field_id": field_id,
                    "mode": state.mode,
                    "path": state.path,
                    "fingerprint": state.fingerprint,
                    "copied": state.copied,
                }
                for (reference, field_id), state in states.items()
            ]
        )
        await self._executor.execute(
            statement.on_conflict_do_update(
                index_elements=[lookup_states.c.record_id, lookup_states.c.field_id],
                set_={
                    name: statement.excluded[name]
                    for name in ("mode", "path", "fingerprint", "copied")
                },
            )
        )
