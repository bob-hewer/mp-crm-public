from datetime import timedelta
from uuid import UUID

from sqlalchemy import delete, func, literal, select, tuple_, update
from sqlalchemy.dialects.postgresql import insert

from mp_crm.core.collaboration.models import Attachment, Comment, FeedEntry, FeedFilter
from mp_crm.orm.collaboration.tables import attachments, blob_deletions, comments, feed
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.errors import fail_value


class CollaborationRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def attachment(
        self, identity: UUID, *, lock: bool = False
    ) -> Attachment | None:
        statement = select(attachments).where(attachments.c.id == identity)
        if lock:
            statement = statement.with_for_update()
        row = (await self._uow.session.execute(statement)).mappings().one_or_none()
        return Attachment(**row) if row else None

    async def reserve_upload(self, value: Attachment) -> None:
        # Reserve cleanup before external IO. A failed or uncertain commit must
        # never delete bytes belonging to metadata that actually committed.
        await self._uow.session.execute(
            blob_deletions.insert().values(
                backend=value.backend,
                blob_key=value.blob_key,
                retry_at=func.clock_timestamp() + timedelta(days=3),
            )
        )

    async def save_attachment(self, value: Attachment) -> None:
        reservation = await self._uow.session.scalar(
            select(blob_deletions.c.blob_key)
            .where(
                blob_deletions.c.backend == value.backend,
                blob_deletions.c.blob_key == value.blob_key,
                func.clock_timestamp() < value.created_at + timedelta(days=3),
            )
            .with_for_update()
        )
        if reservation is None:
            fail_value("Upload expired; upload the file again")
        await self._uow.session.execute(
            attachments.insert().values(
                id=value.id,
                object_id=value.object_id,
                record_id=value.record_id,
                field_key=value.field_key,
                author_id=value.author_id,
                created_at=value.created_at,
                filename=value.filename,
                size=value.size,
                checksum=value.checksum,
                backend=value.backend,
                blob_key=value.blob_key,
            )
        )
        await self._uow.session.execute(
            delete(blob_deletions).where(
                blob_deletions.c.backend == value.backend,
                blob_deletions.c.blob_key == value.blob_key,
            )
        )

    async def bind_attachment(self, identity: UUID, record_id: UUID) -> None:
        await self._uow.session.execute(
            update(attachments)
            .where(attachments.c.id == identity)
            .values(record_id=record_id)
        )

    async def attachments(
        self, object_id: UUID, record_id: UUID, offset: int
    ) -> tuple[Attachment, ...]:
        rows = (
            await self._uow.session.execute(
                select(attachments)
                .where(
                    attachments.c.object_id == object_id,
                    attachments.c.record_id == record_id,
                )
                .order_by(attachments.c.created_at.desc(), attachments.c.id.desc())
                .limit(51)
                .offset(offset)
            )
        ).mappings()
        return tuple(Attachment(**row) for row in rows)

    async def attachment_count(
        self, object_id: UUID, record_id: UUID, readable_fields: tuple[str, ...]
    ) -> int:
        table = attachments.c
        value = await self._uow.session.scalar(
            select(func.count())
            .select_from(attachments)
            .where(
                table.object_id == object_id,
                table.record_id == record_id,
                table.field_key.is_(None) | table.field_key.in_(readable_fields),
            )
        )
        return int(value or 0)

    async def comment(self, identity: UUID) -> Comment | None:
        row = (
            (
                await self._uow.session.execute(
                    select(comments).where(comments.c.id == identity)
                )
            )
            .mappings()
            .one_or_none()
        )
        return Comment(**row) if row else None

    async def save_comment(self, value: Comment) -> bool:
        result = await self._uow.session.execute(
            insert(comments)
            .values(
                id=value.id,
                object_id=value.object_id,
                record_id=value.record_id,
                author_id=value.author_id,
                created_at=value.created_at,
                body=value.body,
                reply_to=value.reply_to,
                attachments=value.attachments,
            )
            .on_conflict_do_nothing(index_elements=[comments.c.id])
            .returning(comments.c.id)
        )
        return result.scalar_one_or_none() is not None

    async def comments(
        self, object_id: UUID, record_id: UUID, cursor: UUID | None
    ) -> tuple[Comment, ...]:
        statement = select(comments).where(
            comments.c.object_id == object_id, comments.c.record_id == record_id
        )
        if cursor is not None:
            anchor = (
                select(comments.c.created_at)
                .where(comments.c.id == cursor)
                .scalar_subquery()
            )
            statement = statement.where(
                tuple_(comments.c.created_at, comments.c.id)
                < tuple_(anchor, literal(cursor))
            )
        rows = (
            await self._uow.session.execute(
                statement.order_by(
                    comments.c.created_at.desc(), comments.c.id.desc()
                ).limit(51)
            )
        ).mappings()
        return tuple(Comment(**row) for row in rows)

    async def feed(
        self, object_id: UUID, record_id: UUID, query: FeedFilter
    ) -> tuple[FeedEntry, ...]:
        statement = select(feed).where(
            feed.c.object_id == object_id, feed.c.record_id == record_id
        )
        if query.cursor is not None:
            statement = statement.where(feed.c.sequence < query.cursor)
        if query.author_id is not None:
            statement = statement.where(feed.c.author_id == query.author_id)
        if query.since is not None:
            statement = statement.where(feed.c.created_at >= query.since)
        if query.until is not None:
            statement = statement.where(feed.c.created_at <= query.until)
        if query.event_type is not None:
            statement = statement.where(feed.c.event_type == query.event_type)
        if query.field is not None:
            statement = statement.where(feed.c.changes.has_key(query.field))
        rows = (
            await self._uow.session.execute(
                statement.order_by(feed.c.sequence.desc()).limit(51)
            )
        ).mappings()
        return tuple(
            FeedEntry(
                row["sequence"],
                row["created_at"],
                row["author_id"],
                row["event_type"],
                row["changes"],
            )
            for row in rows
        )
