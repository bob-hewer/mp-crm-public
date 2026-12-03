"""Bounded trusted retention evidence through the existing identity/audit owners."""

from uuid import UUID

from sqlalchemy import (
    BigInteger,
    Text,
    cast,
    extract,
    func,
    literal,
    literal_column,
    select,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.orm.execution.tables import audit
from mp_crm.orm.relations.tables import relation_query_table
from mp_crm.records.lifecycle import TRASH_RETENTION, retention_operation
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.selection import RowVisibility
from mp_crm.records.storage import identity_table


async def retention_visibility(  # noqa: PLR0913 - exact subject/operation/current ACL proof
    session: AsyncSession,
    definition: ObjectDefinition,
    record_id: UUID,
    operation_id: UUID,
    visibility: RowVisibility,
    *,
    removed: bool,
) -> tuple[bool, tuple[UUID, UUID] | None]:
    if not removed:
        deleted_at = await session.scalar(
            select(identity_table.c.deleted_at).where(
                identity_table.c.object_id == definition.id,
                identity_table.c.id == record_id,
            )
        )
        now = await session.scalar(select(func.clock_timestamp()))
        if (
            deleted_at is None
            or deleted_at + TRASH_RETENTION > now
            or retention_operation(definition.id, record_id, deleted_at) != operation_id
        ):
            return False, None
    if visibility.unrestricted:
        return True, None
    # A batch may precede removal of the ownership link. Capture that same
    # compact witness now, so queued consumers can still authorize after purge.
    if not removed:
        witness = await _current_witness(session, record_id, visibility)
        if witness is not None:
            return True, witness
    return True, await _audit_witness(
        session, definition, record_id, operation_id, visibility
    )


async def _current_witness(
    session: AsyncSession, record_id: UUID, visibility: RowVisibility
) -> tuple[UUID, UUID] | None:
    for match in visibility.alternatives:
        if not match.target_ids:
            continue
        table = relation_query_table(match.relation)
        target_id = await session.scalar(
            select(table.c.target_id)
            .where(
                table.c.source_id == record_id,
                table.c.target_id.in_(match.target_ids),
            )
            .limit(1)
        )
        if target_id is not None:
            return match.relation.id, UUID(str(target_id))
    return None


async def _audit_witness(
    session: AsyncSession,
    definition: ObjectDefinition,
    record_id: UUID,
    operation_id: UUID,
    visibility: RowVisibility,
) -> tuple[UUID, UUID] | None:
    details = cast(audit.c.details_json, JSONB)
    context = cast(audit.c.context_json, JSONB)
    relation_key = details[literal_column("'relationId'")].astext
    target_key = details[literal_column("'targetId'")].astext
    correlation_key = context[literal_column("'correlationId'")].astext
    for match in visibility.alternatives:
        if not match.target_ids:
            continue
        # Point/range probes use all retention-index keys. Keep the fixed event
        # literal visible even to PostgreSQL's generic prepared-query planner.
        row = (
            await session.execute(
                select(relation_key, target_key)
                .where(
                    audit.c.object_key == definition.key,
                    audit.c.record_id == record_id,
                    audit.c.event_type == literal_column("'relation.unlink'"),
                    correlation_key == str(operation_id),
                    relation_key == str(match.relation.id),
                    target_key.in_(tuple(str(value) for value in match.target_ids)),
                    context["actorUserId"].astext == str(SYSTEM_USER_ID),
                    context["effectiveUserId"].astext == str(SYSTEM_USER_ID),
                    context["origin"].astext == "maintenance",
                )
                .limit(1)
            )
        ).one_or_none()
        if row is not None:
            return UUID(str(row[0])), UUID(str(row[1]))
    return None


def retention_job_key(
    record_id: ColumnElement[object], deleted_at: ColumnElement[object]
) -> ColumnElement[str]:
    """The exact discovery/retirement barrier for one original Trash lifetime."""
    return (
        literal(f"event:{SYSTEM_USER_ID}:trash:")
        + cast(record_id, Text)
        + literal(":")
        + cast(cast(extract("epoch", deleted_at) * 1_000_000, BigInteger), Text)
    )
