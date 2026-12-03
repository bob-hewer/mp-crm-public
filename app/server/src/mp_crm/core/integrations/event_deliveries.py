from dataclasses import replace
from uuid import UUID

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_event_visibility import (
    DeletedRecordWitnesses,
    DeletedVisibility,
    deleted_record_witnesses,
    event_visibility_scope,
)
from mp_crm.core.execution.changes import Change
from mp_crm.core.execution.errors import JournalLimitError
from mp_crm.core.execution.i_event_deliveries import (
    MAX_DELIVERIES,
    EventDelivery,
    require_delivery_capacity,
)
from mp_crm.core.execution.models import JobRequest
from mp_crm.core.execution.routing import recipient_key
from mp_crm.core.integrations.event_projection import IntegrationEventProjection
from mp_crm.core.integrations.i_subscription_repository import ISubscriptionRepository
from mp_crm.core.integrations.models import (
    WEBHOOK_HANDLER,
    EventSubscription,
    WebhookJob,
)
from mp_crm.core.workflows.event_deliveries import WorkflowEventDeliveries
from mp_crm.records.errors import ObjectNotFoundError, RecordNotFoundError


class IntegrationEventDeliveries:
    def __init__(
        self,
        repository: ISubscriptionRepository,
        projection: IntegrationEventProjection,
    ) -> None:
        self._repository = repository
        self._projection = projection

    async def resolve(
        self, change: Change, payload: dict[str, object]
    ) -> tuple[EventDelivery, ...]:
        return (await self.resolve_many(((change, payload),)))[0]

    async def resolve_many(
        self,
        entries: tuple[tuple[Change, dict[str, object]], ...],
        *,
        visibility: DeletedRecordWitnesses | None = None,
    ) -> tuple[tuple[EventDelivery, ...], ...]:
        candidates = await self._repository.matching(
            tuple(
                {
                    change.object_key
                    for change, _ in entries
                    if not change.context.suppress_n8n
                }
            )
        )
        deleted, witnesses = (
            visibility if visibility is not None else deleted_record_witnesses(entries)
        )
        result: list[tuple[EventDelivery, ...]] = []
        count = 0
        for change, payload in entries:
            deliveries = await self._resolve(
                change, payload, candidates, deleted, witnesses, MAX_DELIVERIES - count
            )
            count += len(deliveries)
            if count > MAX_DELIVERIES:
                raise JournalLimitError
            result.append(deliveries)
        return tuple(result)

    async def _resolve(  # noqa: PLR0913 - existing event selection plus remaining delivery budget
        self,
        change: Change,
        payload: dict[str, object],
        candidates: tuple[EventSubscription, ...],
        deleted: dict[str, list[str]],
        witnesses: list[DeletedVisibility],
        budget: int,
    ) -> tuple[EventDelivery, ...]:
        if change.context.suppress_n8n or change.record_id is None:
            return ()
        endpoints = {(change.object_key, str(change.record_id))}
        if change.event_type in {"relation.link", "relation.unlink"}:
            endpoints.add((str(payload["targetKey"]), str(payload["targetId"])))
        selected_deleted: dict[str, list[str]] = {}
        for key, identity in endpoints:
            if identity in deleted.get(key, []):
                selected_deleted.setdefault(key, []).append(identity)
        selected_witnesses = [
            item
            for item in witnesses
            if (item.object_key, str(item.record_id)) in endpoints
        ]
        deliveries: list[EventDelivery] = []
        for subscription in candidates:
            legacy_trash = (
                change.event_type == "record.delete"
                and "record.delete" not in subscription.event_types
                and "record.archive" in subscription.event_types
            )
            if subscription.object_key != change.object_key or (
                change.event_type not in subscription.event_types and not legacy_trash
            ):
                continue
            event = (
                {**payload, "type": "record.archive", "canonicalType": "record.delete"}
                if legacy_trash
                else payload
            )
            job = WebhookJob(
                subscriptionId=subscription.id,
                event=event,
                deletedRecords=selected_deleted,
                deletedVisibility=selected_witnesses,
            )
            try:
                (
                    job.deleted_records,
                    job.deleted_visibility,
                ) = await self._projection.visibility_proof(
                    subscription.owner_id, job, change.context
                )
                job.event = await self._projection.project(subscription.owner_id, job)
            except (AccessDeniedError, ObjectNotFoundError, RecordNotFoundError):
                continue
            require_delivery_capacity(len(deliveries), 1, budget)
            event_id = UUID(str(payload["eventId"]))
            context = replace(
                change.context,
                actor_user_id=subscription.owner_id,
                effective_user_id=subscription.owner_id,
                causation_id=event_id,
                depth=change.context.depth + 1,
            )
            deliveries.append(
                EventDelivery(
                    f"integration.{subscription.id}",
                    JobRequest(
                        WEBHOOK_HANDLER,
                        dict(job.model_dump(mode="json", by_alias=True)),
                        context,
                        idempotency_key=f"integration:{subscription.id}:{event_id}",
                        namespace="event",
                        max_attempts=10,
                        recipient_key=recipient_key(subscription.webhook_url),
                    ),
                )
            )
        return tuple(deliveries)


class CombinedEventDeliveries:
    def __init__(
        self,
        workflows: WorkflowEventDeliveries,
        integrations: IntegrationEventDeliveries,
    ) -> None:
        self._workflows = workflows
        self._integrations = integrations

    async def resolve(
        self, change: Change, payload: dict[str, object]
    ) -> tuple[EventDelivery, ...]:
        return (await self.resolve_many(((change, payload),)))[0]

    async def resolve_many(
        self, entries: tuple[tuple[Change, dict[str, object]], ...]
    ) -> tuple[tuple[EventDelivery, ...], ...]:
        visibility = deleted_record_witnesses(entries)
        with event_visibility_scope():
            workflows = await self._workflows.resolve_many(
                entries, visibility=visibility
            )
            integrations = await self._integrations.resolve_many(
                entries, visibility=visibility
            )
        return tuple(
            (*internal, *external)
            for internal, external in zip(workflows, integrations, strict=True)
        )
