"""Recipient inbox projected through current Task read access."""

from collections import defaultdict
from dataclasses import replace
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import RecordQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_object_array
from mp_crm.core.execution.user_notifications import (
    NOTIFICATION_LIMIT,
    IUserNotificationRepository,
    UserNotification,
)
from mp_crm.records.errors import ObjectNotFoundError
from mp_crm.records.field_catalogue import readable_fields


def _task_id(entry: UserNotification) -> UUID | None:
    value = entry.payload.get("taskId")
    return UUID(value) if isinstance(value, str) else None


class NotificationCenter:
    def __init__(
        self,
        uow: IUnitOfWork,
        repository: IUserNotificationRepository,
        authorization: RecordAuthorization,
        queries: AuthorizedRecordQueries,
        scope: RecordScope,
    ) -> None:
        self._uow = uow
        self._repository = repository
        self._authorization = authorization
        self._queries = queries
        self._scope = scope

    async def favorite(
        self, actor: UUID, key: str, identity: UUID, *, enabled: bool | None
    ) -> bool:
        async def operation() -> bool:
            decision = await self._authorization.resolve(actor, key)
            await self._scope.require(decision, identity, "read")
            return await self._repository.favorite(
                actor, decision.definition.id, identity, enabled=enabled
            )

        return await self._uow.execute(operation, read=enabled is None)

    async def mark_all_read(self, actor: UUID) -> None:
        await self._uow.execute(lambda: self._repository.mark_all_read(actor))

    async def _feed(
        self, actor: UUID, entries: tuple[UserNotification, ...]
    ) -> list[UserNotification]:
        grouped: dict[str, list[UserNotification]] = defaultdict(list)
        for entry in entries:
            if entry.kind == "record_feed":
                grouped[str(entry.payload["objectKey"])].append(entry)
        result: list[UserNotification] = []
        for key, group in grouped.items():
            try:
                decision = await self._authorization.resolve(actor, key)
                if (
                    not decision.definition.feed_enabled
                    or not decision.allows("read_feed")
                    or not decision.allows("read")
                ):
                    continue
                ids = tuple(UUID(str(e.payload["recordId"])) for e in group)
                visible = set(await self._scope.visible_ids(decision, ids, "read_feed"))
                visible.intersection_update(
                    await self._scope.visible_ids(decision, ids, "read")
                )
            except (AccessDeniedError, ObjectNotFoundError):
                continue
            allowed = {
                f.key
                for f in readable_fields(decision.definition)
                if f.show_in_feed and not f.archived and decision.field_readable(f.key)
            }
            for entry in group:
                names = entry.payload.get("fields")
                if UUID(str(entry.payload["recordId"])) in visible and is_object_array(
                    names
                ):
                    fields = [f for f in names if isinstance(f, str) and f in allowed]
                    if fields:
                        result.append(
                            replace(entry, payload={**entry.payload, "fields": fields})
                        )
        return result

    async def recent(self, actor: UUID) -> tuple[UserNotification, ...]:
        return (await self.page(actor, 0))[0]

    async def project(
        self,
        actor: UUID,
        entries: tuple[UserNotification, ...],
    ) -> tuple[UserNotification, ...]:
        if not entries:
            return ()
        feed = await self._feed(actor, entries)
        if all(entry.kind == "record_feed" for entry in entries):
            return tuple(feed)
        try:
            decision = await self._authorization.resolve(actor, "Task")
        except AccessDeniedError:
            return tuple(feed)
        if not decision.allows("read"):
            return tuple(feed)
        task_ids = tuple(
            dict.fromkeys(
                task_id for entry in entries if (task_id := _task_id(entry)) is not None
            )
        )
        labels: dict[UUID, object] = {}
        if task_ids:
            title_field = decision.definition.title_field
            page = await self._queries.page(
                actor,
                "Task",
                RecordQuery(limit=len(task_ids)),
                record_ids=task_ids,
                fields=(title_field,) if decision.field_readable(title_field) else (),
            )
            labels = {row.id: row.values.get(title_field) for row in page.items}
        return tuple(
            sorted(
                (*feed, *_project(entries, labels, decision.policy.revision)),
                key=lambda e: e.created_at,
                reverse=True,
            )
        )

    async def page(
        self, actor: UUID, offset: int
    ) -> tuple[tuple[UserNotification, ...], int | None]:
        async def operation() -> tuple[tuple[UserNotification, ...], int | None]:
            entries = await self._repository.recent(actor, offset)
            next_offset = (
                offset + len(entries) if len(entries) == NOTIFICATION_LIMIT else None
            )
            return await self.project(actor, entries), next_offset

        return await self._uow.execute(operation, read=True)

    async def unread_count(self, actor: UUID) -> int:
        async def operation() -> int:
            count = offset = 0
            while True:
                batch = await self._repository.unread(actor, offset)
                count += len(await self.project(actor, batch))
                if len(batch) < NOTIFICATION_LIMIT:
                    return count
                offset += len(batch)

        return await self._uow.execute(operation, read=True)

    async def acknowledge(
        self, actor: UUID, ids: tuple[UUID, ...], *, dismiss: bool
    ) -> None:
        await self._uow.execute(
            lambda: self._repository.acknowledge(actor, ids, dismiss=dismiss)
        )


def _project(
    entries: tuple[UserNotification, ...],
    labels: dict[UUID, object],
    policy_revision: int,
) -> tuple[UserNotification, ...]:
    result: list[UserNotification] = []
    for entry in entries:
        task_id = _task_id(entry)
        if task_id is not None and task_id in labels:
            title = labels[task_id]
            payload = {**entry.payload, "title": title}
            if entry.kind == "workflow_request" and title != entry.payload.get("title"):
                payload.pop("titleKey", None)
            result.append(replace(entry, payload=payload))
        elif (
            entry.kind == "task_digest"
            and entry.payload.get("policyRevision") == policy_revision
        ):
            result.append(
                replace(
                    entry,
                    payload={
                        k: v for k, v in entry.payload.items() if k != "policyRevision"
                    },
                )
            )
    return tuple(result)
