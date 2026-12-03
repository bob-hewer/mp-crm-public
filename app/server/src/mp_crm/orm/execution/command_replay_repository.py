"""PostgreSQL adapter for actor-scoped synchronous command replay."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast

from sqlalchemy import func, select, tuple_

from mp_crm.core.auth.i_clock import (
    IClock,  # noqa: TC001 - Dishka resolves runtime hints
)
from mp_crm.core.execution.json_codec import json_object, record_json
from mp_crm.core.execution.replay_keys import replay_deadline
from mp_crm.orm.execution.tables import command_replays
from mp_crm.orm.unit_of_work import (
    SqlAlchemyUnitOfWork,  # noqa: TC001 - DI runtime hints
)
from mp_crm.records.errors import IdempotencyKeyExpiredError, fail_value

if TYPE_CHECKING:
    from datetime import datetime
    from uuid import UUID

MAX_PURGE_BATCH = 1000


class CommandReplayRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork, clock: IClock) -> None:
        self._uow, self._clock = uow, clock

    async def lock(self, actor_id: UUID, operation: str, key: str) -> None:
        token = f"{actor_id}:{operation}:{key}"
        await self._uow.session.execute(
            select(func.pg_advisory_xact_lock(func.hashtextextended(token, 0)))
        )
        expiry = replay_deadline(key, self._clock.now())
        if expiry is None and await self.get(actor_id, operation, key) is None:
            # Once a legacy key disappears, its age cannot be proved. Reusing it
            # could duplicate a committed command whose result was purged.
            raise IdempotencyKeyExpiredError

    async def get(
        self, actor_id: UUID, operation: str, key: str
    ) -> tuple[str, dict[str, object]] | None:
        row = (
            (
                await self._uow.session.execute(
                    select(command_replays).where(
                        command_replays.c.actor_id == actor_id,
                        command_replays.c.operation == operation,
                        command_replays.c.idempotency_key == key,
                    )
                )
            )
            .mappings()
            .one_or_none()
        )
        replay_deadline(key, self._clock.now())
        if row is None:
            return None
        if cast("datetime", row["expires_at"]) <= self._clock.now():
            raise IdempotencyKeyExpiredError
        return str(row["request_hash"]), json_object(
            str(row["response_json"]), record=True
        )

    async def save(
        self,
        actor_id: UUID,
        operation: str,
        key: str,
        request_hash: str,
        response: dict[str, object],
    ) -> None:
        expiry = replay_deadline(key, self._clock.now())
        if expiry is None:
            raise IdempotencyKeyExpiredError
        await self._uow.session.execute(
            command_replays.insert().values(
                actor_id=actor_id,
                operation=operation,
                idempotency_key=key,
                request_hash=request_hash,
                response_json=record_json(response),
                expires_at=expiry,
            )
        )

    async def purge_expired(self, limit: int = 1000) -> int:
        """Remove one bounded, nonblocking batch inside the caller's transaction."""
        if type(limit) is not int or not 1 <= limit <= MAX_PURGE_BATCH:
            fail_value("Replay cleanup batch must contain between 1 and 1000 rows")
        pending = (
            select(
                command_replays.c.actor_id,
                command_replays.c.operation,
                command_replays.c.idempotency_key,
            )
            .where(command_replays.c.expires_at <= self._clock.now())
            .order_by(command_replays.c.expires_at)
            .limit(limit)
            .with_for_update(skip_locked=True)
        )
        removed = await self._uow.session.execute(
            command_replays.delete()
            .where(
                tuple_(
                    command_replays.c.actor_id,
                    command_replays.c.operation,
                    command_replays.c.idempotency_key,
                ).in_(pending)
            )
            .returning(command_replays.c.idempotency_key)
        )
        return len(removed.all())
