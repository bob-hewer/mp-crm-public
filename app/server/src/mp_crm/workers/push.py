"""Delivery outside the business transaction using a bounded, recoverable lease."""

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import partial
from http import HTTPStatus
from uuid import UUID

import httpx
from sqlalchemy import delete, func, select, update

from mp_crm.core.access.notification_center import NotificationCenter
from mp_crm.core.config import Settings
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.execution.models import RunResult
from mp_crm.core.execution.user_notifications import (
    UserNotification,
    notification_categories,
)
from mp_crm.core.integrations.web_push import push_headers, push_origin
from mp_crm.orm.push_tables import deliveries, push_key, subscriptions
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.records.storage import user_notifications as inbox

MAX_ATTEMPTS = 6
LEASE = timedelta(minutes=1)


def push_enabled(values: dict[str, object], entry: UserNotification) -> bool:
    options = values.get("notifications")
    if not is_string_object(options):
        return False
    categories = options.get("categories")
    if not is_string_object(categories):
        return False
    for category in notification_categories(entry):
        channels = categories.get(category)
        if is_string_object(channels) and channels.get("push") is True:
            return True
    return False


@dataclass(frozen=True)
class Claim:
    notice: UUID
    subscription: UUID
    recipient: UUID
    attempt: int
    endpoint: str
    pem: bytes


class PushWorker:
    def __init__(
        self,
        uow: SqlAlchemyUnitOfWork,
        preferences: IPreferenceRepository,
        center: NotificationCenter,
        settings: Settings,
    ) -> None:
        self._uow = uow
        self._preferences = preferences
        self._center = center
        self._subject = (
            settings.auth_web_origin
            if settings.auth_web_origin.startswith("https://")
            else "mailto:postmaster@localhost"
        )

    async def _claim(self) -> Claim | RunResult:
        session = self._uow.session
        row = (
            (
                await session.execute(
                    select(
                        inbox,
                        subscriptions.c.id.label("subscription"),
                        subscriptions.c.endpoint,
                        subscriptions.c.recipient.label("owner"),
                        deliveries.c.attempt,
                    )
                    .select_from(
                        deliveries.join(inbox).join(
                            subscriptions,
                            deliveries.c.subscription_id == subscriptions.c.id,
                        )
                    )
                    .where(
                        deliveries.c.available_at <= func.now(),
                        inbox.c.created_at <= func.now(),
                    )
                    .order_by(
                        deliveries.c.available_at,
                        deliveries.c.notice_id,
                        deliveries.c.subscription_id,
                    )
                    .limit(1)
                    .with_for_update(of=deliveries, skip_locked=True)
                )
            )
            .mappings()
            .first()
        )
        if row is None:
            return RunResult(None, "idle")
        match = (
            deliveries.c.notice_id == row["id"],
            deliveries.c.subscription_id == row["subscription"],
        )
        entry = UserNotification(
            row["id"],
            row["kind"],
            row["created_at"],
            row["read_at"] is not None,
            row["payload"],
        )
        recipient = row["recipient"]
        if (
            entry.read
            or row["dismissed_at"] is not None
            or row["owner"] != recipient
            or not push_enabled((await self._preferences.get(recipient)).values, entry)
            or not await self._center.project(recipient, (entry,))
        ):
            await session.execute(delete(deliveries).where(*match))
            return RunResult(entry.id, "skipped")
        attempt = row["attempt"] + 1
        await session.execute(
            update(deliveries)
            .where(*match)
            .values(attempt=attempt, available_at=datetime.now(UTC) + LEASE)
        )
        pem = (await session.execute(select(push_key.c.pem))).scalar_one()
        return Claim(
            entry.id, row["subscription"], recipient, attempt, row["endpoint"], pem
        )

    async def once(self) -> RunResult:
        claim = await self._uow.execute(self._claim)
        if isinstance(claim, RunResult):
            return claim
        origin = push_origin(claim.endpoint)
        headers = push_headers(claim.pem, origin, self._subject)
        try:
            # A short-lived transport negotiates HTTP/2 for APNs. Direct transport
            # use avoids logging the secret endpoint URL at HTTPX INFO level.
            async with httpx.AsyncHTTPTransport(
                http2=True, trust_env=False
            ) as transport:
                request = httpx.Request(
                    "POST",
                    claim.endpoint,
                    headers=headers,
                    content=b"",
                    extensions={"timeout": httpx.Timeout(8).as_dict()},
                )
                response = await transport.handle_async_request(request)
                status = response.status_code
                await response.aclose()
        except httpx.TransportError:
            status = HTTPStatus.SERVICE_UNAVAILABLE
        return await self._uow.execute(partial(self._finish, claim, status))

    async def _finish(self, claim: Claim, status: int) -> RunResult:
        session = self._uow.session
        match = (
            deliveries.c.subscription_id == claim.subscription,
            deliveries.c.notice_id == claim.notice,
            deliveries.c.attempt == claim.attempt,
        )
        if status in {HTTPStatus.NOT_FOUND, HTTPStatus.GONE}:
            await session.execute(
                delete(subscriptions).where(
                    subscriptions.c.id == claim.subscription,
                    subscriptions.c.recipient == claim.recipient,
                )
            )
        retry = (
            status in {HTTPStatus.TOO_MANY_REQUESTS, HTTPStatus.REQUEST_TIMEOUT}
            or status >= HTTPStatus.INTERNAL_SERVER_ERROR
        )
        if retry and claim.attempt < MAX_ATTEMPTS:
            await session.execute(
                update(deliveries)
                .where(*match)
                .values(
                    available_at=datetime.now(UTC)
                    + timedelta(seconds=10 * 2**claim.attempt)
                )
            )
            return RunResult(claim.notice, "retry")
        await session.execute(delete(deliveries).where(*match))
        accepted = HTTPStatus.OK <= status < HTTPStatus.MULTIPLE_CHOICES
        return RunResult(claim.notice, "succeeded" if accepted else "failed")
