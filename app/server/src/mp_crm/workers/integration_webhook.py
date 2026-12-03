"""Claim and authorize in a transaction; send after commit; acknowledge with fencing."""

import asyncio
from dataclasses import replace
from uuid import uuid4

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.execution.context import execution_context
from mp_crm.core.execution.errors import ExecutionValidationError, LostLeaseError
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.execution.models import JobClaim, RunResult
from mp_crm.core.integrations.event_projection import IntegrationEventProjection
from mp_crm.core.integrations.i_subscription_repository import ISubscriptionRepository
from mp_crm.core.integrations.models import WEBHOOK_HANDLER, WebhookJob
from mp_crm.core.integrations.webhooks import (
    IIntegrationSecretCipher,
    IIntegrationWebhookTransport,
    WebhookDelivery,
)
from mp_crm.workers.failures import fail_claim
from mp_crm.workers.host import LEASE
from mp_crm.workers.ports import WorkerPorts


class IntegrationWebhookWorker:
    def __init__(
        self,
        ports: WorkerPorts,
        subscriptions: ISubscriptionRepository,
        projection: IntegrationEventProjection,
        transport: IIntegrationWebhookTransport,
        cipher: IIntegrationSecretCipher,
    ) -> None:
        self._ports = ports
        self._subscriptions = subscriptions
        self._projection = projection
        self._transport = transport
        self._cipher = cipher

    async def _load(self, claim: JobClaim) -> WebhookDelivery | None:
        job = await self._ports.repository.lock_claim(claim)
        payload = WebhookJob.model_validate(json_object(job.payload_json))
        subscription = await self._subscriptions.get(payload.subscription_id)
        if subscription is None:
            return None
        if subscription.owner_id != job.context.effective_user_id:
            raise AccessDeniedError
        if (
            payload.event.get("objectKey") != subscription.object_key
            or payload.event.get("type") not in subscription.event_types
        ):
            raise ExecutionValidationError
        event = await self._projection.project(subscription.owner_id, payload)
        return WebhookDelivery(
            subscription.id,
            subscription.webhook_url,
            self._cipher.open(subscription.encrypted_secret),
            event,
        )

    async def once(self) -> RunResult:
        claim = await self._ports.transactions.execute(
            lambda: self._ports.repository.claim(
                (WEBHOOK_HANDLER,), uuid4(), LEASE, fair=True
            )
        )
        if claim is None:
            return RunResult(None, "idle")
        with execution_context(
            replace(claim.job.context, origin="worker", causation_id=claim.job.id)
        ):
            try:
                async with asyncio.timeout(claim.job.timeout_seconds):
                    delivery = await self._ports.application.execute(
                        lambda: self._load(claim), read=True
                    )
                    if delivery is not None:
                        await self._transport.send(delivery)
                    await self._ports.application.execute(lambda: self._complete(claim))
            except LostLeaseError:
                return RunResult(claim.job.id, "lease_lost")
            except Exception as error:  # noqa: BLE001 - sanitized fenced durable attempt status.
                return await fail_claim(self._ports, claim, error)
        return RunResult(claim.job.id, "succeeded")

    async def _complete(self, claim: JobClaim) -> None:
        await self._ports.repository.complete(claim)
        self._ports.recorder.action(
            "job.succeeded", "Job", claim.job.id, {"attempt": claim.epoch}
        )
