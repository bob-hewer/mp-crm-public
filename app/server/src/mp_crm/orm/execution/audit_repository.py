"""Read immutable audit entries; callers must pass the administrator boundary."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from sqlalchemy import select, text

from mp_crm.orm.execution.tables import audit

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork


class AuditRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def field_changes(
        self, object_key: str, record_id: UUID, since: int, through: int
    ) -> tuple[dict[str, object], ...]:
        """Only attribution, never historical values; caller applies current ACL."""
        rows = (
            await self._uow.session.execute(
                text("""
            WITH changed AS (
                SELECT sequence, occurred_at, context_json::jsonb AS context,
                       details_json::jsonb AS details
                FROM mp_audit_entry
                WHERE object_key = :object_key AND record_id = :record_id
                  AND event_type IN ('record.create', 'record.update',
                                     'record.calculate',
                                     'record.archive', 'record.restore',
                                     'record.delete')
                  AND (details_json::jsonb->'after'->>'version')::bigint > :since
                  AND (details_json::jsonb->'after'->>'version')::bigint <= :through
            ), fields AS (
                SELECT key, sequence, occurred_at, context
                FROM changed CROSS JOIN LATERAL
                    jsonb_array_elements_text(details->'changedFields') AS field(key)
                UNION ALL
                SELECT '$relation:' || (a.details_json::jsonb->>'relationId'),
                       a.sequence, a.occurred_at, a.context_json::jsonb
                FROM mp_audit_entry a
                WHERE a.event_type IN ('relation.link', 'relation.unlink')
                  AND ((a.object_key = :object_key AND a.record_id = :record_id)
                    OR (a.details_json::jsonb->>'targetKey' = :object_key
                        AND a.details_json::jsonb->>'targetId' = :record_text))
                  AND EXISTS (SELECT 1 FROM changed c WHERE
                    c.context->>'correlationId' =
                        a.context_json::jsonb->>'correlationId')
            )
            SELECT DISTINCT ON (key) key, occurred_at,
                context->>'actorUserId' AS actor, context->>'origin' AS origin
            FROM fields ORDER BY key, sequence DESC
        """),
                {
                    "object_key": object_key,
                    "record_id": record_id,
                    "record_text": str(record_id),
                    "since": since,
                    "through": through,
                },
            )
        ).mappings()
        return tuple(
            {
                "field": row["key"],
                "actorId": row["actor"],
                "at": row["occurred_at"].isoformat(),
                "origin": row["origin"],
            }
            for row in rows
        )

    async def page(
        self,
        limit: int,
        offset: int,
        *,
        object_key: str | None = None,
        record_id: UUID | None = None,
    ) -> tuple[dict[str, object], ...]:
        statement = select(audit)
        if object_key is not None:
            statement = statement.where(audit.c.object_key == object_key)
        if record_id is not None:
            statement = statement.where(audit.c.record_id == record_id)
        rows = (
            await self._uow.session.execute(
                statement.order_by(audit.c.sequence).limit(limit).offset(offset)
            )
        ).mappings()
        return tuple(
            {
                "id": str(row["id"]),
                "sequence": int(row["sequence"]),
                "occurredAt": row["occurred_at"].isoformat(),
                "type": row["event_type"],
                "objectKey": row["object_key"],
                "recordId": str(row["record_id"]) if row["record_id"] else None,
                "context": json.loads(row["context_json"]),
                "details": json.loads(row["details_json"]),
            }
            for row in rows
        )
