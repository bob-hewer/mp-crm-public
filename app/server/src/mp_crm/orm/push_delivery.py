"""Store browser subscriptions and enqueue a delivery per registered device."""

from datetime import datetime
from uuid import UUID, uuid4

from sqlalchemy import delete, literal, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.core.integrations.web_push import public_key
from mp_crm.orm.push_tables import deliveries, push_key, subscriptions
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork


async def queue_notification_push(
    executor: AsyncSession | AsyncConnection,
    identity: UUID,
    recipient: UUID,
    visible_at: datetime,
) -> None:
    await executor.execute(
        insert(deliveries)
        .from_select(
            ["subscription_id", "notice_id", "available_at"],
            select(subscriptions.c.id, literal(identity), literal(visible_at)).where(
                subscriptions.c.recipient == recipient
            ),
        )
        .on_conflict_do_nothing()
    )


class PushSubscriptions:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def public_key(self, _actor: UUID) -> str:
        async def read() -> str:
            pem = (await self._uow.session.execute(select(push_key.c.pem))).scalar_one()
            return public_key(pem)

        return await self._uow.execute(read, read=True)

    async def subscribe(self, actor: UUID, endpoint: str) -> None:
        async def save() -> None:
            await self._uow.session.execute(
                insert(subscriptions)
                .values(id=uuid4(), recipient=actor, endpoint=endpoint)
                .on_conflict_do_update(
                    index_elements=[subscriptions.c.endpoint],
                    set_={"recipient": actor},
                    where=subscriptions.c.recipient != actor,
                )
            )

        await self._uow.execute(save)

    async def unsubscribe(self, actor: UUID, endpoint: str) -> None:
        async def remove() -> None:
            await self._uow.session.execute(
                delete(subscriptions).where(
                    subscriptions.c.recipient == actor,
                    subscriptions.c.endpoint == endpoint,
                )
            )

        await self._uow.execute(remove)

    async def enabled(self, actor: UUID, endpoint: str) -> bool:
        async def read() -> bool:
            return (
                await self._uow.session.scalar(
                    select(subscriptions.c.id).where(
                        subscriptions.c.recipient == actor,
                        subscriptions.c.endpoint == endpoint,
                    )
                )
                is not None
            )

        return await self._uow.execute(read, read=True)
