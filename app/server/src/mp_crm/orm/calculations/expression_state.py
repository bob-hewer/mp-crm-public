"""Load and persist expression state under the materializer's record locks."""

from __future__ import annotations

from dataclasses import asdict
from typing import TYPE_CHECKING
from uuid import UUID

from pydantic import TypeAdapter
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from mp_crm.calculations.expression_state import ExpressionState
from mp_crm.orm.record_number_counters import (
    backfill_record_numbers,
    next_record_number,
)
from mp_crm.records.storage import (
    expression_revisions,
    expression_states,
    generated_drafts,
)

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.records.models import FieldDefinition
    from mp_crm.relations.models import RecordReference

_STATE = TypeAdapter(ExpressionState)


class ExpressionStates:
    def __init__(self, executor: AsyncConnection | AsyncSession) -> None:
        self._executor = executor
        self._loaded: dict[UUID, dict[UUID, ExpressionState]] = {}
        self._allocated: dict[tuple[UUID, UUID], int] = {}

    async def prime(self, references: frozenset[RecordReference]) -> None:
        ids = {ref.record_id for ref in references} - self._loaded.keys()
        if not ids:
            return
        self._loaded.update({record_id: {} for record_id in ids})
        rows = (
            await self._executor.execute(
                select(expression_states).where(expression_states.c.record_id.in_(ids))
            )
        ).mappings()
        for row in rows:
            self._loaded[row["record_id"]][row["field_id"]] = _STATE.validate_python(
                row["state"]
            )

    async def load(
        self, reference: RecordReference, field: FieldDefinition
    ) -> ExpressionState | None:
        await self.prime(frozenset({reference}))
        return self._loaded[reference.record_id].get(field.id)

    async def number(
        self, reference: RecordReference, field: FieldDefinition, *, backfill: bool
    ) -> int:
        address = (reference.record_id, field.id)
        if address not in self._allocated:
            if backfill:
                (number,) = await backfill_record_numbers(self._executor, field, 1)
            else:
                reserved = await self._executor.scalar(
                    select(
                        generated_drafts.c.allocations[str(field.id)].as_string()
                    ).where(generated_drafts.c.id == reference.record_id)
                )
                number = (
                    int(reserved)
                    if reserved is not None
                    else await next_record_number(self._executor, field)
                )
            self._allocated[address] = number
        return self._allocated[address]

    async def reserve(
        self, field: FieldDefinition, references: tuple[RecordReference, ...]
    ) -> None:
        missing = tuple(
            reference
            for reference in references
            if (state := self._loaded[reference.record_id].get(field.id)) is None
            or state.number is None
        )
        if missing:
            numbers = await backfill_record_numbers(self._executor, field, len(missing))
            self._allocated.update(
                ((reference.record_id, field.id), number)
                for reference, number in zip(missing, numbers, strict=True)
            )

    async def save(
        self,
        catalogue: CalculationCatalogue,
        states: dict[tuple[RecordReference, str], ExpressionState],
    ) -> None:
        if not states:
            return
        revisions: dict[tuple[UUID, str], dict[str, object]] = {}
        records: list[dict[str, object]] = []
        for (reference, key), state in states.items():
            field = catalogue.field(reference.object_key, key)
            template = catalogue.nodes[(reference.object_key, key)].spec.template
            if template is None:
                raise AssertionError
            address = (field.id, state.revision)
            if address not in revisions:
                revisions[address] = {
                    "field_id": field.id,
                    "revision": state.revision,
                    "template": asdict(template),
                }
            records.append(
                {
                    "record_id": reference.record_id,
                    "field_id": field.id,
                    "state": asdict(state),
                }
            )
        await self._executor.execute(
            insert(expression_revisions)
            .values(list(revisions.values()))
            .on_conflict_do_nothing()
        )
        statement = insert(expression_states).values(records)
        await self._executor.execute(
            statement.on_conflict_do_update(
                index_elements=[
                    expression_states.c.record_id,
                    expression_states.c.field_id,
                ],
                set_={"state": statement.excluded.state},
            )
        )
