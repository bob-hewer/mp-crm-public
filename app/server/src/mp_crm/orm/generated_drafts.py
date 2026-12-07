"""One private reservation per creation draft; issued numbers are never reused."""

from __future__ import annotations

import hashlib
from typing import TYPE_CHECKING

from pydantic import TypeAdapter
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert

from mp_crm.fields.generated import format_record_number, generate_record_uuid
from mp_crm.orm.record_number_counters import next_record_number
from mp_crm.records.errors import fail_conflict
from mp_crm.records.storage import generated_drafts, identity_table

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

    from mp_crm.records.models import ObjectDefinition


_ALLOCATIONS = TypeAdapter(dict[str, str])


async def lock_draft(session: AsyncSession, draft_id: UUID) -> None:
    lock = int.from_bytes(
        hashlib.sha256(f"record.generated.draft:{draft_id}".encode()).digest()[:8],
        signed=True,
    )
    await session.execute(select(func.pg_advisory_xact_lock(lock)))


async def draft_allocations(
    session: AsyncSession, draft_id: UUID, object_id: UUID, actor_id: UUID | None
) -> dict[str, str]:
    row = (
        (
            await session.execute(
                select(generated_drafts).where(generated_drafts.c.id == draft_id)
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        return {}
    if row["object_id"] != object_id or row["actor_id"] != actor_id:
        fail_conflict("Record identifier is reserved by another draft")
    return _ALLOCATIONS.validate_python(row["allocations"])


def draft_generated_values(
    definition: ObjectDefinition, allocations: dict[str, str]
) -> tuple[dict[str, str], dict[str, str]]:
    values: dict[str, str] = {}
    numbers: dict[str, str] = {}
    for field in definition.fields:
        value = allocations.get(str(field.id))
        if value is None or field.archived:
            continue
        if field.type == "uuid":
            values[field.key] = value
        elif field.type == "auto_number":
            values[field.key] = format_record_number(field, int(value))
        elif (
            field.type == "expression"
            and field.calculation
            and field.calculation.template
            and field.calculation.template.has_number
        ):
            numbers[field.key] = value
    return values, numbers


async def reserve_draft(
    session: AsyncSession, definition: ObjectDefinition, draft_id: UUID, actor_id: UUID
) -> tuple[dict[str, str], dict[str, str]]:
    await lock_draft(session, draft_id)
    if await session.scalar(
        select(identity_table.c.id).where(identity_table.c.id == draft_id)
    ):
        fail_conflict("This draft has already been saved")
    allocations = await draft_allocations(session, draft_id, definition.id, actor_id)
    previous = set(allocations)
    for field in sorted(definition.fields, key=lambda item: item.id):
        key = str(field.id)
        if field.archived or key in allocations:
            continue
        if field.type == "uuid":
            allocations[key] = generate_record_uuid(field)
        elif field.type == "auto_number" or (
            field.type == "expression"
            and field.calculation
            and field.calculation.template
            and field.calculation.template.has_number
        ):
            allocations[key] = str(await next_record_number(session, field))
    if allocations.keys() != previous:
        await session.execute(
            insert(generated_drafts)
            .values(
                id=draft_id,
                object_id=definition.id,
                actor_id=actor_id,
                allocations=allocations,
            )
            .on_conflict_do_update(
                index_elements=[generated_drafts.c.id],
                set_={"allocations": allocations},
            )
        )
    return draft_generated_values(definition, allocations)


async def discard_draft(
    session: AsyncSession, draft_id: UUID, object_id: UUID, actor_id: UUID | None
) -> None:
    await lock_draft(session, draft_id)
    await session.execute(
        delete(generated_drafts).where(
            generated_drafts.c.id == draft_id,
            generated_drafts.c.actor_id == actor_id,
            generated_drafts.c.object_id == object_id,
        )
    )


async def move_draft_allocation(
    connection: AsyncConnection, object_id: UUID, old_field_id: UUID, new_field_id: UUID
) -> None:
    """Keep the original reservation when publication replaces an expression field."""
    previous = str(old_field_id)
    allocations = generated_drafts.c.allocations
    await connection.execute(
        update(generated_drafts)
        .where(generated_drafts.c.object_id == object_id, allocations.has_key(previous))
        .values(
            allocations=allocations.op("-")(previous).concat(
                func.jsonb_build_object(str(new_field_id), allocations[previous])
            )
        )
    )
