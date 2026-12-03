from typing import TYPE_CHECKING, cast
from uuid import UUID

from sqlalchemy import RowMapping, delete, func, select

from mp_crm.core.integrations.models import EventSubscription
from mp_crm.orm.integrations.tables import subscriptions
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork

if TYPE_CHECKING:
    from datetime import datetime


def _subscription(row: RowMapping) -> EventSubscription:
    return EventSubscription(
        UUID(str(row["id"])),
        UUID(str(row["owner_id"])),
        str(row["object_key"]),
        tuple(cast("list[str]", row["event_types"])),
        str(row["webhook_url"]),
        cast("bytes", row["encrypted_secret"]),
        cast("datetime", row["created_at"]),
        cast("str | None", row["idempotency_key"]),
        cast("str | None", row["request_hash"]),
    )


class SubscriptionRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def lock_owner(self, owner_id: UUID) -> None:
        await self._uow.session.execute(
            select(
                func.pg_advisory_xact_lock(
                    func.hashtextextended("integration-events:" + str(owner_id), 0)
                )
            )
        )

    async def list_for_owner(self, owner_id: UUID) -> tuple[EventSubscription, ...]:
        rows = (
            await self._uow.session.execute(
                select(subscriptions)
                .where(subscriptions.c.owner_id == owner_id)
                .order_by(subscriptions.c.created_at, subscriptions.c.id)
            )
        ).mappings()
        return tuple(_subscription(row) for row in rows)

    async def get(self, subscription_id: UUID) -> EventSubscription | None:
        row = (
            (
                await self._uow.session.execute(
                    select(subscriptions).where(subscriptions.c.id == subscription_id)
                )
            )
            .mappings()
            .one_or_none()
        )
        return None if row is None else _subscription(row)

    async def matching(
        self, object_keys: tuple[str, ...]
    ) -> tuple[EventSubscription, ...]:
        if not object_keys:
            return ()
        rows = (
            await self._uow.session.execute(
                select(subscriptions).where(subscriptions.c.object_key.in_(object_keys))
            )
        ).mappings()
        return tuple(_subscription(row) for row in rows)

    async def insert(self, subscription: EventSubscription) -> None:
        await self._uow.session.execute(
            subscriptions.insert().values(
                id=subscription.id,
                owner_id=subscription.owner_id,
                object_key=subscription.object_key,
                event_types=list(subscription.event_types),
                webhook_url=subscription.webhook_url,
                encrypted_secret=subscription.encrypted_secret,
                created_at=subscription.created_at,
                idempotency_key=subscription.idempotency_key,
                request_hash=subscription.request_hash,
            )
        )

    async def delete(self, subscription_id: UUID, owner_id: UUID) -> None:
        await self._uow.session.execute(
            delete(subscriptions).where(
                subscriptions.c.id == subscription_id,
                subscriptions.c.owner_id == owner_id,
            )
        )
