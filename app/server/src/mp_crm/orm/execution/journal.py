"""Audit, immutable event and subscription deliveries persist before the same commit."""

import hashlib
import json
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from dataclasses import replace
from uuid import UUID, uuid4

from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.core.execution.changes import Change, ChangeBuffer
from mp_crm.core.execution.context import (
    MAX_AUTOMATION_DEPTH,
    current_context,
    ensure_context,
    execution_context,
)
from mp_crm.core.execution.errors import ExecutionValidationError, JournalLimitError
from mp_crm.core.execution.i_event_deliveries import MAX_DELIVERIES, IEventDeliveries
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.execution.models import JobRequest
from mp_crm.core.execution.subscriptions import SubscriptionRegistry
from mp_crm.orm.collaboration.capture import capture_feed
from mp_crm.orm.execution.cache_revisions import bump_revisions, domains_for_changes
from mp_crm.orm.execution.enqueue import enqueue_jobs
from mp_crm.orm.execution.observer import BUFFER_KEY, buffer_for
from mp_crm.orm.execution.tables import audit, events, receipts
from mp_crm.orm.live_updates import notify_changes
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.models import RecordResult
from mp_crm.relations.models import RecordReference

JOURNAL_INSERT_BATCH = 1000


def _payload(change: Change, event_id: UUID, audit_id: UUID) -> dict[str, object]:
    details = json.loads(change.details_json)
    payload: dict[str, object] = {
        "version": 1,
        "eventId": str(event_id),
        "auditId": str(audit_id),
        "type": change.event_type,
        "origin": change.context.origin,
        "objectKey": change.object_key,
        "recordId": str(change.record_id) if change.record_id else None,
        "changedFields": details.get("changedFields", []),
    }
    if "version" in details:
        payload["recordVersion"] = details["version"]
    lifecycle = {
        "record.delete": "trash",
        "record.restore": "active",
        "record.purge": "purged",
    }.get(change.event_type)
    if lifecycle is not None:
        payload["lifecycle"] = lifecycle
    after = details.get("after")
    for name in ("relationId", "targetKey", "targetId"):
        if name in details:
            payload[name] = details[name]
    if change.event_type == "pipeline.transition":
        for name in (
            "pipelineId",
            "fromStageId",
            "toStageId",
            "transitionId",
            "historyId",
            "enteredAt",
            "durationSeconds",
            "pipelineHooks",
        ):
            payload[name] = details.get(name)
    if isinstance(after, dict) and "version" in after:
        payload["recordVersion"] = after["version"]
    return payload


async def persist_changes(
    executor: AsyncSession | AsyncConnection,
    buffer: ChangeBuffer,
    subscriptions: SubscriptionRegistry,
    dynamic: IEventDeliveries | None = None,
) -> None:
    deliveries = 0
    changes = buffer.entries()
    if not changes:
        return
    await bump_revisions(executor, domains_for_changes(changes))
    await capture_feed(executor, changes)
    entries = await _persist_entries(executor, changes)
    delivery_rows: list[dict[str, object]] = []
    requests: list[JobRequest] = []
    # Internal workflow recursion and external subscriptions have separate guards.
    # The durable journal still records both kinds of suppression in context.
    eligible = [
        entry
        for entry in entries
        if entry[0].context.effective_user_id is not None
        and entry[0].context.depth < MAX_AUTOMATION_DEPTH
    ]
    resolved = (
        await dynamic.resolve_many(
            tuple((change, payload) for change, _, payload, _ in eligible)
        )
        if dynamic is not None
        else tuple(() for _ in eligible)
    )
    for (change, event_id, payload, _), selected in zip(
        eligible, resolved, strict=True
    ):
        if dynamic is not None:
            for delivery in selected:
                deliveries += 1
                if deliveries > MAX_DELIVERIES:
                    raise JournalLimitError
                requests.append(delivery.request)
                delivery_rows.append(
                    {
                        "event_id": event_id,
                        "subscription": delivery.subscription,
                        "subscription_version": 1,
                    }
                )
        matching = (
            ()
            if change.context.suppress_automation
            else subscriptions.matching(change.event_type, change.object_key)
        )
        for subscription in matching:
            deliveries += 1
            if deliveries > MAX_DELIVERIES:
                raise JournalLimitError
            identity = f"{event_id}:{subscription.key}:{subscription.version}"
            idempotency = (
                "event:" + hashlib.sha256(identity.encode("utf-8")).hexdigest()
            )
            context = replace(
                change.context, causation_id=event_id, depth=change.context.depth + 1
            )
            requests.append(
                JobRequest(
                    subscription.handler,
                    payload,
                    context,
                    idempotency_key=idempotency,
                    namespace="event",
                ),
            )
            delivery_rows.append(
                {
                    "event_id": event_id,
                    "subscription": subscription.key,
                    "subscription_version": subscription.version,
                }
            )
    if delivery_rows:
        queued = await enqueue_jobs(executor, tuple(requests))
        for row, result in zip(delivery_rows, queued, strict=True):
            row["job_id"] = result.job.id
        await executor.execute(receipts.insert().values(delivery_rows))
    await notify_changes(executor, changes)


async def _persist_entries(
    executor: AsyncSession | AsyncConnection, changes: tuple[Change, ...]
) -> list[tuple[Change, UUID, dict[str, object], str | None]]:
    entries: list[tuple[Change, UUID, dict[str, object], str | None]] = []
    audit_rows: list[dict[str, object]] = []
    event_rows: list[dict[str, object]] = []
    for change in changes:
        event_id, audit_id = uuid4(), uuid4()
        change.context.validate()
        payload = _payload(change, event_id, audit_id)
        reason = _suppression(change)
        context_json = change.context.encoded()
        audit_rows.append(
            {
                "id": audit_id,
                "event_type": change.event_type,
                "object_key": change.object_key,
                "record_id": change.record_id,
                "details_json": change.details_json,
                "context_json": context_json,
            }
        )
        event_rows.append(
            {
                "id": event_id,
                "audit_id": audit_id,
                "event_type": change.event_type,
                "object_key": change.object_key,
                "record_id": change.record_id,
                "payload_json": canonical_json(payload),
                "context_json": context_json,
                "suppression_reason": reason,
            }
        )
        entries.append((change, event_id, payload, reason))
    # Preserve ChangeBuffer order and audit sequence allocation; events reference
    # existing audit rows, and all delivery jobs reference existing events.
    # Bound each SQL statement below PostgreSQL's bind-parameter ceiling without
    # splitting the operation's transaction, order or audit/event FK dependency.
    for offset in range(0, len(audit_rows), JOURNAL_INSERT_BATCH):
        await executor.execute(
            audit.insert().values(audit_rows[offset : offset + JOURNAL_INSERT_BATCH])
        )
    for offset in range(0, len(event_rows), JOURNAL_INSERT_BATCH):
        await executor.execute(
            events.insert().values(event_rows[offset : offset + JOURNAL_INSERT_BATCH])
        )
    return entries


def _suppression(change: Change) -> str | None:
    if change.context.suppress_automation:
        return "explicit"
    if change.context.effective_user_id is None:
        return "no_effective_user"
    if change.context.depth >= MAX_AUTOMATION_DEPTH:
        return "depth_limit"
    return None


@asynccontextmanager
async def publication_capture(
    connection: AsyncConnection, subscriptions: SubscriptionRegistry
) -> AsyncGenerator[ChangeBuffer]:
    previous = buffer_for(connection)
    if previous is not None:
        yield previous
        return
    with ensure_context():
        context = replace(current_context(), origin="schema", suppress_automation=True)
        with execution_context(context):
            buffer = ChangeBuffer()
            connection.info[BUFFER_KEY] = buffer
            try:
                yield buffer
                await persist_changes(connection, buffer, subscriptions)
            finally:
                connection.info.pop(BUFFER_KEY, None)


class TransactionJournal:
    def __init__(
        self,
        uow: SqlAlchemyUnitOfWork,
        subscriptions: SubscriptionRegistry,
        dynamic: IEventDeliveries | None = None,
    ) -> None:
        self._uow = uow
        self._subscriptions = subscriptions
        self._dynamic = dynamic

    def _buffer(self) -> ChangeBuffer:
        buffer = buffer_for(self._uow.session)
        if buffer is None:
            raise ExecutionValidationError
        return buffer

    def record(
        self,
        object_id: UUID,
        before: RecordResult | None,
        after: RecordResult,
        *,
        reason: str = "record",
    ) -> None:
        self._buffer().record(object_id, before, after, reason=reason)

    def relation(
        self,
        relation_id: UUID,
        source: RecordReference,
        target: RecordReference,
        *,
        added: bool,
    ) -> None:
        self._buffer().relation(relation_id, source, target, added=added)

    def action(
        self,
        event_type: str,
        object_key: str,
        record_id: UUID | None,
        details: dict[str, object],
    ) -> None:
        self._buffer().action(event_type, object_key, record_id, details)

    async def flush(self, buffer: ChangeBuffer) -> None:
        await persist_changes(
            self._uow.session, buffer, self._subscriptions, self._dynamic
        )
