"""Persist view ranks and advance only the moved record's generic version."""

import hashlib
from uuid import UUID

from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert

from mp_crm.orm.presentation.query_builder import ranked_ids
from mp_crm.orm.presentation.tables import boards, positions
from mp_crm.presentation.kanban_order import MAX_ORDERED_RECORDS, RANK_STEP
from mp_crm.records.errors import fail_conflict, fail_not_found, fail_value
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.query import RecordQueryPlan
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.selection import RecordSelection


class OrderRepository:
    def __init__(self, records: RecordRepository, registry: Registry) -> None:
        self._records = records
        self._registry = registry

    async def lock(self, definition: ObjectDefinition, status: str) -> None:
        digest = hashlib.sha256(f"{definition.id}:{status}".encode()).digest()
        key = int.from_bytes(digest[:4], "big", signed=True)
        await self._records.session.execute(
            select(func.pg_advisory_xact_lock(19794, key))
        )
        # A never-mutated board has implicit revision 1. Only a mutation creates
        # its row, under the same board lock that serializes rank changes.
        await self._records.session.execute(
            insert(boards)
            .values(
                object_id=definition.id,
                status_field_id=definition.field(status).id,
                revision=1,
            )
            .on_conflict_do_nothing()
        )

    async def board_revision(self, definition: ObjectDefinition, status: str) -> int:
        revision = await self._records.session.scalar(
            select(boards.c.revision).where(
                boards.c.object_id == definition.id,
                boards.c.status_field_id == definition.field(status).id,
            )
        )
        if revision is None:
            return 1
        if not isinstance(revision, int):
            raise TypeError
        return revision

    async def advance_board(
        self, definition: ObjectDefinition, status: str, expected_revision: int
    ) -> int:
        result = await self._records.session.scalar(
            update(boards)
            .where(
                boards.c.object_id == definition.id,
                boards.c.status_field_id == definition.field(status).id,
                boards.c.revision == expected_revision,
            )
            .values(revision=boards.c.revision + 1)
            .returning(boards.c.revision)
        )
        if not isinstance(result, int):
            fail_conflict("The Kanban board changed; refresh it and retry")
        return result

    async def column_order(
        self,
        definition: ObjectDefinition,
        status: str,
        option: str | None,
        *,
        selection: RecordSelection | None = None,
    ) -> tuple[UUID, ...]:
        # Internal full order is not returned publicly. Anchor access is checked
        # separately.
        table = await self._registry.table(self._records.session, definition)
        query = RecordQueryPlan(definition, selection or RecordSelection())
        ids = tuple(
            (
                await self._records.session.execute(
                    ranked_ids(
                        query,
                        table,
                        status,
                        option,
                        tables=self._registry.query_tables(self._records.session),
                    ).limit(MAX_ORDERED_RECORDS + 1)
                )
            ).scalars()
        )
        if len(ids) > MAX_ORDERED_RECORDS:
            fail_value("Kanban reorder needs a narrower bounded column")
        return ids

    async def replace(
        self,
        definition: ObjectDefinition,
        status: str,
        option: str | None,
        order: tuple[UUID, ...],
    ) -> None:
        if not order:
            return
        statement = insert(positions).values(
            [
                {
                    "object_id": definition.id,
                    "status_field_id": definition.field(status).id,
                    "record_id": record_id,
                    "column_key": "u" if option is None else "v:" + option,
                    "rank_value": (index + 1) * RANK_STEP,
                }
                for index, record_id in enumerate(order)
            ]
        )
        statement = statement.on_conflict_do_update(
            index_elements=[
                positions.c.object_id,
                positions.c.status_field_id,
                positions.c.record_id,
            ],
            set_={
                "column_key": statement.excluded.column_key,
                "rank_value": statement.excluded.rank_value,
            },
        )
        await self._records.session.execute(statement)

    async def advance_record(
        self,
        definition: ObjectDefinition,
        record_id: UUID,
        expected_version: int,
        actor_id: UUID,
    ) -> RecordResult:
        current = await self._records.get(definition, record_id, lock=True)
        if current is None:
            fail_not_found("Moved record is no longer active")
        if current.version != expected_version:
            fail_conflict("Moved record changed")
        return await self._records.update_values(
            definition,
            record_id,
            {},
            current.version + 1,
            current.deleted_at,
            actor_id=actor_id,
        )
