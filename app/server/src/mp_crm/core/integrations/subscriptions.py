import hashlib
from datetime import UTC, datetime
from uuid import UUID, uuid4

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.errors import (
    ExecutionConflictError,
    ExecutionNotFoundError,
    ExecutionValidationError,
)
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.integrations.i_subscription_repository import ISubscriptionRepository
from mp_crm.core.integrations.models import (
    MAX_SUBSCRIPTIONS_PER_OWNER,
    EventSubscription,
    SubscriptionCreate,
)
from mp_crm.core.integrations.webhooks import IIntegrationSecretCipher

MAX_IDEMPOTENCY_KEY_LENGTH = 128


class EventSubscriptions:
    def __init__(
        self,
        uow: IUnitOfWork,
        repository: ISubscriptionRepository,
        authorization: RecordAuthorization,
        cipher: IIntegrationSecretCipher,
    ) -> None:
        self._uow = uow
        self._repository = repository
        self._authorization = authorization
        self._cipher = cipher

    async def create(
        self,
        actor: UUID,
        command: SubscriptionCreate,
        idempotency_key: str | None = None,
    ) -> EventSubscription:
        async def operation() -> EventSubscription:
            decision = await self._authorization.resolve(actor, command.object_key)
            decision.require("read")
            if idempotency_key is not None and (
                not 1 <= len(idempotency_key) <= MAX_IDEMPOTENCY_KEY_LENGTH
                or not idempotency_key.isascii()
                or not idempotency_key.isprintable()
            ):
                raise ExecutionValidationError
            request_hash = hashlib.sha256(
                canonical_json(command.model_dump(by_alias=True)).encode()
            ).hexdigest()
            await self._repository.lock_owner(actor)
            existing = await self._repository.list_for_owner(actor)
            if idempotency_key is not None:
                replay = next(
                    (
                        item
                        for item in existing
                        if item.idempotency_key == idempotency_key
                    ),
                    None,
                )
                if replay is not None:
                    if replay.request_hash != request_hash:
                        raise ExecutionConflictError
                    return replay
            if len(existing) >= MAX_SUBSCRIPTIONS_PER_OWNER:
                raise ExecutionValidationError
            subscription = EventSubscription(
                uuid4(),
                actor,
                command.object_key,
                tuple(command.event_types),
                command.webhook_url,
                self._cipher.seal(command.secret),
                datetime.now(UTC),
                idempotency_key,
                request_hash,
            )
            await self._repository.insert(subscription)
            return subscription

        return await self._uow.execute(operation)

    async def list(self, actor: UUID) -> tuple[EventSubscription, ...]:
        return await self._uow.execute(
            lambda: self._repository.list_for_owner(actor), read=True
        )

    async def get(self, actor: UUID, subscription_id: UUID) -> EventSubscription:
        async def operation() -> EventSubscription:
            item = await self._repository.get(subscription_id)
            if item is None or item.owner_id != actor:
                raise ExecutionNotFoundError
            return item

        return await self._uow.execute(operation, read=True)

    async def delete(self, actor: UUID, subscription_id: UUID) -> None:
        async def operation() -> None:
            await self.get(actor, subscription_id)
            await self._repository.delete(subscription_id, actor)

        await self._uow.execute(operation)
