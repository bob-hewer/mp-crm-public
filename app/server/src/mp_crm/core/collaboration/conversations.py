from dataclasses import replace
from datetime import UTC, datetime
from typing import cast
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.collaboration.i_repository import ICollaborationRepository
from mp_crm.core.collaboration.models import Comment, FeedFilter
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.fields.rich_text import document, has_text
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.field_catalogue import AUTHOR_KEYS, readable_fields

PAGE_SIZE = 50
MAX_COMMENT_CHARS = 20_000
MAX_COMMENT_FILES = 20


class RecordConversations:
    def __init__(  # noqa: PLR0913 - Explicit transaction, authorization and persistence ports.
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        repository: ICollaborationRepository,
        queries: AuthorizedRecordQueries,
        recorder: IChangeRecorder,
    ) -> None:
        self._uow, self._authorization, self._scope = uow, authorization, scope
        self._repository, self._queries = repository, queries
        self._recorder = recorder

    async def _authors(
        self, actor: UUID, identities: tuple[UUID, ...]
    ) -> list[dict[str, object]]:
        return await self._labels(actor, "User", identities)

    async def _labels(
        self, actor: UUID, key: str, identities: tuple[UUID, ...]
    ) -> list[dict[str, object]]:
        try:
            decision = await self._authorization.resolve(actor, key, reference=True)
        except AccessDeniedError:
            return []
        if not decision.allows("read") or not identities:
            return []
        return await self._queries.labels_by_ids(actor, key, identities)

    async def feed(
        self, actor: UUID, key: str, record_id: UUID, query: FeedFilter
    ) -> dict[str, object]:
        if (
            (query.since and query.since.tzinfo is None)
            or (query.until and query.until.tzinfo is None)
            or (query.since and query.until and query.since > query.until)
        ):
            fail_value("Invalid feed date range")

        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(actor, key)
            await self._scope.require(decision, record_id, "read_feed")
            if not decision.definition.feed_enabled:
                raise AccessDeniedError
            allowed = {
                field.key: field
                for field in readable_fields(decision.definition)
                if field.show_in_feed and decision.field_readable(field.key)
            }
            if query.field and query.field not in allowed:
                raise AccessDeniedError
            rows = await self._repository.feed(decision.definition.id, record_id, query)
            items: list[dict[str, object]] = []
            visible_changes = {
                row.sequence: {
                    field: value
                    for field, value in row.changes.items()
                    if field in allowed
                    and is_string_object(value)
                    and value.get("fieldId") == str(allowed[field].id)
                }
                for row in rows[:PAGE_SIZE]
            }
            labels = await self._relation_labels(
                actor,
                [
                    value
                    for changes in visible_changes.values()
                    for value in changes.values()
                ],
            )
            audit_authors = tuple(
                dict.fromkeys(
                    UUID(str(item["id"]))
                    for changes in visible_changes.values()
                    for field, change in changes.items()
                    if field in AUTHOR_KEYS and allowed[field].storage == "envelope"
                    for name in ("before", "after")
                    for item in self._references(change, name)
                )
            )
            if audit_authors:
                labels.update(
                    {
                        ("User", str(identity)): {**label, "objectKey": "User"}
                        for identity, label in (
                            await self._queries.participant_labels(
                                decision, audit_authors
                            )
                        ).items()
                    }
                )
            for row in rows[:PAGE_SIZE]:
                changes = {
                    field: self._visible_change(value, labels)
                    for field, value in visible_changes[row.sequence].items()
                }
                if changes:
                    items.append(
                        {
                            "id": str(row.sequence),
                            "createdAt": row.created_at.isoformat(),
                            "authorId": str(row.author_id) if row.author_id else None,
                            "eventType": row.event_type,
                            "changes": changes,
                        }
                    )
            ids = tuple(
                dict.fromkeys(
                    UUID(str(item["authorId"]))
                    for item in items
                    if item["authorId"] is not None
                )
            )
            return {
                "items": items,
                "authors": await self._authors(actor, ids),
                "nextCursor": rows[PAGE_SIZE - 1].sequence
                if len(rows) > PAGE_SIZE
                else None,
            }

        return await self._uow.execute(operation, read=True)

    @staticmethod
    def _references(change: dict[str, object], name: str) -> list[dict[str, object]]:
        value = change.get(name)
        return cast(
            "list[dict[str, object]]",
            value if isinstance(value, list) else [value] if value else [],
        )

    async def _relation_labels(
        self, actor: UUID, changes: list[dict[str, object]]
    ) -> dict[tuple[str, str], dict[str, object]]:
        requested: dict[str, set[UUID]] = {}
        for change in changes:
            if change["fieldType"] not in {"relation", "relation_many"}:
                continue
            for name in ("before", "after"):
                for item in self._references(change, name):
                    requested.setdefault(str(item["objectKey"]), set()).add(
                        UUID(str(item["id"]))
                    )
        labels: dict[tuple[str, str], dict[str, object]] = {}
        for key, identities in requested.items():
            for item in await self._labels(actor, key, tuple(sorted(identities))):
                labels[key, str(item["id"])] = {**item, "objectKey": key}
        return labels

    def _visible_change(
        self,
        change: dict[str, object],
        labels: dict[tuple[str, str], dict[str, object]],
    ) -> dict[str, object]:
        if change["fieldType"] not in {"relation", "relation_many"}:
            return change
        result = dict(change)
        for name in ("before", "after"):
            visible = [
                labels[(str(item["objectKey"]), str(item["id"]))]
                for item in self._references(change, name)
                if (str(item["objectKey"]), str(item["id"])) in labels
            ]
            result[name] = (
                visible
                if change["fieldType"] == "relation_many"
                else next(iter(visible), None)
            )
        return result

    async def comments(
        self, actor: UUID, key: str, record_id: UUID, cursor: UUID | None
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(actor, key)
            await self._scope.require(decision, record_id, "read")
            rows = await self._repository.comments(
                decision.definition.id, record_id, cursor
            )
            ids = tuple(dict.fromkeys(row.author_id for row in rows[:PAGE_SIZE]))
            return {
                "items": [row.public() for row in rows[:PAGE_SIZE]],
                "authors": await self._authors(actor, ids),
                "nextCursor": str(rows[PAGE_SIZE - 1].id)
                if len(rows) > PAGE_SIZE
                else None,
            }

        return await self._uow.execute(operation, read=True)

    async def post(  # noqa: PLR0913 - Authenticated comment content and parent identity.
        self,
        actor: UUID,
        key: str,
        record_id: UUID,
        identity: UUID,
        body: dict[str, object],
        reply_to: UUID | None,
        attachments: tuple[UUID, ...],
    ) -> dict[str, object]:
        document(body)
        if (
            len(str(body)) > MAX_COMMENT_CHARS
            or len(attachments) > MAX_COMMENT_FILES
            or len(set(attachments)) != len(attachments)
        ):
            fail_value("Comment exceeds its size limit")
        if not attachments and not has_text(body):
            fail_value("Comment cannot be empty")

        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(actor, key)
            await self._scope.require(decision, record_id, "comment")
            comment = Comment(
                identity,
                decision.definition.id,
                record_id,
                actor,
                datetime.now(UTC),
                body,
                reply_to,
                attachments,
            )
            existing = await self._repository.comment(identity)
            if existing is not None:
                return self._replay(existing, comment)
            if reply_to is not None:
                reply = await self._repository.comment(reply_to)
                if (
                    reply is None
                    or reply.object_id != decision.definition.id
                    or reply.record_id != record_id
                ):
                    raise AccessDeniedError
            for attachment_id in attachments:
                item = await self._repository.attachment(attachment_id, lock=True)
                if (
                    item is None
                    or item.object_id != decision.definition.id
                    or item.record_id != record_id
                    or item.field_key is not None
                ):
                    raise AccessDeniedError
            await self._mentions(actor, body)
            return await self._save_comment(key, comment)

        return await self._uow.execute(operation)

    async def _save_comment(self, key: str, comment: Comment) -> dict[str, object]:
        if not await self._repository.save_comment(comment):
            existing = await self._repository.comment(comment.id)
            if existing is None:
                fail_conflict("Comment identity was already used")
            return self._replay(existing, comment)
        self._recorder.action(
            "record.comment", key, comment.record_id, {"commentId": str(comment.id)}
        )
        return comment.public()

    @staticmethod
    def _replay(existing: Comment, expected: Comment) -> dict[str, object]:
        if replace(existing, created_at=expected.created_at) != expected:
            fail_conflict("Comment identity was already used")
        return existing.public()

    async def _mentions(self, actor: UUID, body: dict[str, object]) -> None:
        pending = [body]
        mentioned: set[UUID] = set()
        while pending:
            node = pending.pop()
            if node.get("type") == "mention":
                attrs = cast("dict[str, object]", node.get("attrs", {}))
                mentioned.add(UUID(str(attrs["id"])))
            pending.extend(cast("list[dict[str, object]]", node.get("content", [])))
        if mentioned:
            result = await self._queries.labels(
                actor, "User", record_ids=tuple(mentioned), limit=100
            )
            rows = cast("list[dict[str, object]]", result["items"])
            if {UUID(str(row["id"])) for row in rows} != mentioned:
                raise AccessDeniedError
