"""Atomic PostgreSQL admission counters: reserve BEFORE expensive password work."""

import math
from datetime import datetime
from typing import TYPE_CHECKING, cast

from sqlalchemy import delete, or_, select, update
from sqlalchemy.dialects.postgresql import insert

from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.identity.user_state import USER_ENTITY_KEY
from mp_crm.orm.auth.tables import authentication_tables
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry

if TYPE_CHECKING:
    from sqlalchemy.engine import RowMapping


class LoginThrottle:
    def __init__(
        self,
        uow: SqlAlchemyUnitOfWork,
        registry: Registry,
        policy: AuthenticationPolicy,
    ) -> None:
        self._uow = uow
        self._registry = registry
        self._policy = policy

    async def reserve(self, account: bytes, address: bytes, now: datetime) -> int:
        definition = await self._registry.get(self._uow.session, USER_ENTITY_KEY)
        table = authentication_tables(
            await self._registry.table(self._uow.session, definition)
        ).throttle
        limits = {
            account: self._policy.account_attempts,
            address: self._policy.address_attempts,
        }
        # Address admission precedes creation of an attacker-selected account
        # key. Every caller takes address then account locks in this order.
        rows: list[RowMapping] = []
        for key in dict.fromkeys((address, account)):
            await self._uow.session.execute(
                insert(table)
                .values(
                    key_hash=key,
                    attempt_count=0,
                    window_started_at=now,
                    blocked_until=None,
                    updated_at=now,
                )
                .on_conflict_do_nothing(index_elements=[table.c.key_hash])
            )
            row = (
                (
                    await self._uow.session.execute(
                        select(table).where(table.c.key_hash == key).with_for_update()
                    )
                )
                .mappings()
                .one()
            )
            rows.append(row)
            blocked = cast("datetime | None", row["blocked_until"])
            if blocked is not None and blocked > now:
                await self._expire(now)
                return max(1, math.ceil((blocked - now).total_seconds()))
        for row in rows:
            key = bytes(row["key_hash"])
            window = cast("datetime", row["window_started_at"])
            count = int(row["attempt_count"])
            if (
                row["blocked_until"] is not None
                or now - window >= self._policy.attempt_window
            ):
                window, count = now, 0
            count += 1
            blocked_until = (
                now + self._policy.block_duration if count >= limits[key] else None
            )
            await self._uow.session.execute(
                update(table)
                .where(table.c.key_hash == key)
                .values(
                    attempt_count=count,
                    window_started_at=window,
                    blocked_until=blocked_until,
                    updated_at=now,
                )
            )
        await self._expire(now)
        return 0

    async def _expire(self, now: datetime) -> None:
        """Bound retention work; never wait for another admission's row locks."""
        definition = await self._registry.get(self._uow.session, USER_ENTITY_KEY)
        table = authentication_tables(
            await self._registry.table(self._uow.session, definition)
        ).throttle
        cutoff = now - max(self._policy.attempt_window, self._policy.block_duration)
        expired = (
            select(table.c.key_hash)
            .where(
                table.c.updated_at < cutoff,
                or_(table.c.blocked_until.is_(None), table.c.blocked_until <= now),
            )
            .order_by(table.c.updated_at, table.c.key_hash)
            .limit(128)
            .with_for_update(skip_locked=True)
        )
        await self._uow.session.execute(
            delete(table).where(table.c.key_hash.in_(expired))
        )

    async def clear_account(self, account: bytes) -> None:
        definition = await self._registry.get(self._uow.session, USER_ENTITY_KEY)
        table = authentication_tables(
            await self._registry.table(self._uow.session, definition)
        ).throttle
        await self._uow.session.execute(
            delete(table).where(table.c.key_hash == account)
        )
