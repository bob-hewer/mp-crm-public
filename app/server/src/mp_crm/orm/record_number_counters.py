"""Transactional allocation of live and reserved backfill record numbers."""

from typing import cast

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.fields.catalogue import BIGINT_MAX
from mp_crm.records.errors import fail_definition, fail_rule
from mp_crm.records.generated_values import (
    NumberCounterState,
    merge_number_counter_state,
    number_counter_state,
)
from mp_crm.records.models import FieldDefinition, ObjectDefinition
from mp_crm.records.storage import identity_table, record_number_counters


async def initialize_number_counters(
    connection: AsyncConnection,
    definition: ObjectDefinition,
    additions: tuple[FieldDefinition, ...],
) -> None:
    fields = [
        field for field in additions if field.type in {"auto_number", "expression"}
    ]
    if not fields:
        return
    # The publication gate drains record writers before this count and retains
    # exclusivity until the typed column and the reserved range are committed.
    legacy_count = (
        await connection.execute(
            select(func.count())
            .select_from(identity_table)
            .where(identity_table.c.object_id == definition.id)
        )
    ).scalar_one()
    values: list[dict[str, object]] = []
    for field in fields:
        before_start = number_start(field) - 1
        template = field.calculation.template if field.calculation is not None else None
        reserved_end = before_start + (
            legacy_count if template is None or template.has_number else 0
        )
        if reserved_end > BIGINT_MAX:
            fail_definition("Numerator reservation exceeds the supported range")
        values.append(
            {
                "field_id": field.id,
                "last_value": reserved_end,
                "reserved_floor": before_start,
                "reserved_end": reserved_end,
                "last_backfill_value": before_start,
            }
        )
    await connection.execute(record_number_counters.insert(), values)


def number_start(field: FieldDefinition) -> int:
    template = field.calculation.template if field.calculation else None
    return (
        template.start if template is not None else cast("int", field.config["start"])
    )


async def next_record_number(
    session: AsyncConnection | AsyncSession, field: FieldDefinition
) -> int:
    table = record_number_counters
    floor = number_start(field) - 1
    number = await session.scalar(
        update(table)
        .where(table.c.field_id == field.id, table.c.last_value < BIGINT_MAX)
        .values(last_value=func.greatest(table.c.last_value, floor) + 1)
        .returning(table.c.last_value)
    )
    if type(number) is not int:
        fail_rule("has no available numbers", field=field.key)
    return number


async def backfill_record_numbers(
    session: AsyncConnection | AsyncSession, field: FieldDefinition, count: int
) -> tuple[int, ...]:
    table = record_number_counters
    match = table.c.field_id == field.id
    counter = (
        await session.execute(select(table).where(match).with_for_update())
    ).one()
    reserved_start = int(counter.last_backfill_value) + 1
    reserved_count = min(count, int(counter.reserved_end) - reserved_start + 1)
    live = int(counter.last_value)
    live_count = count - reserved_count
    if live_count:
        live = max(live, number_start(field) - 1)
    if live + live_count > BIGINT_MAX:
        fail_rule("has no available numbers", field=field.key)
    await session.execute(
        update(table)
        .where(match)
        .values(
            last_backfill_value=reserved_start + reserved_count - 1,
            last_value=live + live_count,
        )
    )
    return (
        *range(reserved_start, reserved_start + reserved_count),
        *range(live + 1, live + live_count + 1),
    )


async def restore_number_counter(
    session: AsyncConnection | AsyncSession,
    field: FieldDefinition,
    incoming: NumberCounterState,
) -> None:
    table = record_number_counters
    match = table.c.field_id == field.id
    row = (
        (await session.execute(select(table).where(match).with_for_update()))
        .mappings()
        .one()
    )
    existing = number_counter_state(
        {key: row[key] for key in NumberCounterState.__required_keys__}
    )
    if existing is None:
        raise AssertionError
    state = merge_number_counter_state(incoming, existing)
    if state != existing:
        await session.execute(update(table).where(match).values(**state))
