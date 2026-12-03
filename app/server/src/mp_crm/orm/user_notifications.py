"""Persist delivery, read state and dismissal under the recipient identity."""

from uuid import UUID, uuid4

from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert

from mp_crm.core.execution.user_notifications import (
    NOTIFICATION_LIMIT,
    NotificationKind,
    UserNotification,
)
from mp_crm.orm.collaboration.tables import favorites
from mp_crm.orm.push_delivery import queue_notification_push
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.storage import user_notifications as notifications


class UserNotificationRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def deliver(
        self,
        recipient: UUID,
        kind: NotificationKind,
        key: str,
        payload: dict[str, object],
    ) -> None:
        inserted = await self._uow.session.execute(
            insert(notifications)
            .values(
                id=uuid4(),
                recipient=recipient,
                kind=kind,
                delivery_key=key,
                created_at=func.statement_timestamp(),
                payload=payload,
            )
            .on_conflict_do_nothing(constraint="uq_user_notification_delivery")
            .returning(notifications.c.id, notifications.c.created_at)
        )
        if row := inserted.first():
            await queue_notification_push(
                self._uow.session, row.id, recipient, row.created_at
            )

    async def favorite(
        self, recipient: UUID, object_id: UUID, record_id: UUID, *, enabled: bool | None
    ) -> bool:
        match = (
            favorites.c.recipient == recipient,
            favorites.c.object_id == object_id,
            favorites.c.record_id == record_id,
        )
        if enabled is None:
            return bool(
                await self._uow.session.scalar(
                    select(favorites.c.recipient).where(*match)
                )
            )
        if enabled:
            await self._uow.session.execute(
                insert(favorites)
                .values(recipient=recipient, object_id=object_id, record_id=record_id)
                .on_conflict_do_nothing()
            )
        else:
            await self._uow.session.execute(delete(favorites).where(*match))
        return enabled

    async def mark_all_read(self, recipient: UUID) -> None:
        cutoff = func.statement_timestamp()
        await self._uow.session.execute(
            update(notifications)
            .where(
                notifications.c.recipient == recipient,
                notifications.c.created_at <= cutoff,
                notifications.c.read_at.is_(None),
                notifications.c.dismissed_at.is_(None),
            )
            .values(read_at=cutoff)
        )

    async def recent(
        self, recipient: UUID, offset: int = 0
    ) -> tuple[UserNotification, ...]:
        return await self._page(recipient, offset, unread=False)

    async def unread(
        self, recipient: UUID, offset: int
    ) -> tuple[UserNotification, ...]:
        return await self._page(recipient, offset, unread=True)

    async def _page(
        self, recipient: UUID, offset: int, *, unread: bool
    ) -> tuple[UserNotification, ...]:
        rows = (
            await self._uow.session.execute(
                select(notifications)
                .where(
                    notifications.c.recipient == recipient,
                    notifications.c.dismissed_at.is_(None),
                    notifications.c.created_at <= func.statement_timestamp(),
                    *([notifications.c.read_at.is_(None)] if unread else []),
                )
                .order_by(notifications.c.created_at.desc(), notifications.c.id.desc())
                .limit(NOTIFICATION_LIMIT)
                .offset(offset)
            )
        ).mappings()
        return tuple(
            UserNotification(
                row["id"],
                row["kind"],
                row["created_at"],
                row["read_at"] is not None,
                row["payload"],
            )
            for row in rows
        )

    async def acknowledge(
        self,
        recipient: UUID,
        ids: tuple[UUID, ...],
        *,
        dismiss: bool,
    ) -> None:
        column = notifications.c.dismissed_at if dismiss else notifications.c.read_at
        await self._uow.session.execute(
            update(notifications)
            .where(
                notifications.c.recipient == recipient,
                notifications.c.id.in_(ids),
                column.is_(None),
            )
            .values({column: func.statement_timestamp()})
        )
