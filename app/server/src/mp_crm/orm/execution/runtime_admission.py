"""Prepared-process/worker presence and transaction fencing for recovery clocks."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING

from sqlalchemy import func, select, text, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import SQLAlchemyError

from mp_crm.core.execution.errors import RuntimeNotReadyError
from mp_crm.orm.execution.tables import runtime_state

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, AsyncSession

PRESENCE_KEY = 0x43524D01
FENCE_KEY = 0x43524D02
ADMISSION_KEY = 0x43524D03
WORKER_PRESENCE_KEY = 0x43524D04
OWNER_PROBE_SECONDS = 1.0
OWNER_PROBE_TIMEOUT_SECONDS = 3.0
_LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class RuntimeTicket:
    generation: int
    ready_at: datetime
    namespace: int
    owner_pid: int
    owner_started_at: datetime


class RuntimeAdmission:
    """One pool-counted session stays present after all configured caches prepare."""

    def __init__(self, engine: AsyncEngine, *, capacity: int) -> None:
        self._engine = engine
        self._capacity = capacity
        self._connection: AsyncConnection | None = None
        self._ticket: RuntimeTicket | None = None
        self._required = False
        self._lost = False
        self._owner_lock = asyncio.Lock()
        self._on_lost: Callable[[], None] | None = None
        self._deployment_ready: Callable[[AsyncConnection], Awaitable[bool]] | None = (
            None
        )
        self._worker = False

    @property
    def ready(self) -> bool:
        return self._ticket is not None and not self._lost

    @property
    def lost(self) -> bool:
        return self._lost

    @property
    def ticket(self) -> RuntimeTicket:
        if not self.ready or self._ticket is None:
            raise RuntimeNotReadyError
        return self._ticket

    def _mark_lost(self, reason: str) -> None:
        if self._lost:
            return
        self._lost = True
        _LOGGER.warning("Runtime admission lost: %s", reason)
        if self._on_lost is not None:
            self._on_lost()

    def require_ready(self) -> None:
        """SQL-free configuration reads use process readiness, never an epoch proof."""
        if self._required:
            _ = self.ticket

    async def start(
        self,
        on_lost: Callable[[], None] | None = None,
        *,
        worker: bool = False,
        deployment_ready: Callable[[AsyncConnection], Awaitable[bool]] | None = None,
    ) -> RuntimeTicket:
        async with self._owner_lock:
            if self._required:
                raise RuntimeNotReadyError
            self._required = True
            if self._capacity < 2:  # noqa: PLR2004 - owner plus at least one ordinary connection
                message = (
                    "Runtime preparation requires capacity for owner and operations"
                )
                raise ValueError(message)
            self._on_lost = on_lost
            self._deployment_ready = deployment_ready
            self._worker = worker
            connection = await self._engine.connect()
            self._connection = connection
            try:
                ticket = await self._admit(connection)
                # Admission above requires a real transaction. Subsequent owner
                # probes and session unlocks do not; retain the same session L.
                await connection.execution_options(isolation_level="AUTOCOMMIT")
            except BaseException:
                self._lost = True
                # Cancellation can lose acknowledgement of a session lock. Never
                # return such a connection to the pool with an uncertain count.
                await connection.invalidate()
                await connection.close()
                self._connection = None
                raise
            else:
                self._ticket = ticket
                return ticket

    async def _admit(self, connection: AsyncConnection) -> RuntimeTicket:
        async with connection.begin():
            if self._deployment_ready is not None and not await self._deployment_ready(
                connection
            ):
                raise RuntimeNotReadyError
            owner = (
                (
                    await connection.execute(
                        text("""
                    SELECT n.oid::bigint AS namespace, a.pid, a.backend_start
                    FROM pg_namespace n CROSS JOIN pg_stat_activity a
                    WHERE n.nspname=current_schema() AND a.pid=pg_backend_pid()
                """)
                    )
                )
                .mappings()
                .one()
            )
            namespace, pid, started = (
                owner["namespace"],
                owner["pid"],
                owner["backend_start"],
            )
            if (
                not isinstance(namespace, int)
                or not isinstance(pid, int)
                or not isinstance(started, datetime)
            ):
                raise RuntimeNotReadyError
            namespace = namespace if namespace < 1 << 31 else namespace - (1 << 32)
            # G serializes admission. Own shared L must precede the upgrade
            # probe, so another holder dying mid-join cannot create an epoch race.
            await connection.execute(
                select(func.pg_advisory_xact_lock(namespace, ADMISSION_KEY))
            )
            await connection.execute(
                select(func.pg_advisory_lock_shared(namespace, PRESENCE_KEY))
            )
            exclusive = bool(
                await connection.scalar(
                    select(func.pg_try_advisory_lock(namespace, PRESENCE_KEY))
                )
            )
            if exclusive:
                # Existing admitted UoWs finish under shared F. New epoch state
                # commits only after that old work has drained.
                await connection.execute(
                    select(func.pg_advisory_xact_lock(namespace, FENCE_KEY))
                )
                statement = insert(runtime_state).values(
                    singleton=True, generation=1, ready_at=func.clock_timestamp()
                )
                row = (
                    await connection.execute(
                        statement.on_conflict_do_update(
                            index_elements=[runtime_state.c.singleton],
                            set_={
                                "generation": runtime_state.c.generation + 1,
                                "ready_at": func.clock_timestamp(),
                            },
                        ).returning(
                            runtime_state.c.generation, runtime_state.c.ready_at
                        )
                    )
                ).one()
                await connection.execute(
                    select(func.pg_advisory_unlock(namespace, PRESENCE_KEY))
                )
            else:
                row = (
                    await connection.execute(
                        select(
                            runtime_state.c.generation, runtime_state.c.ready_at
                        ).where(runtime_state.c.singleton.is_(True))
                    )
                ).one_or_none()
                if row is None:
                    raise RuntimeNotReadyError
            generation, ready_at = row
            if not isinstance(generation, int) or not isinstance(ready_at, datetime):
                raise RuntimeNotReadyError
            if self._worker:
                await self._admit_worker(connection, namespace)
            # The context commits before returning: shared session L remains,
            # but G/F and the row transaction end before start publishes a ticket.
            return RuntimeTicket(generation, ready_at, namespace, pid, started)

    async def _admit_worker(self, connection: AsyncConnection, namespace: int) -> None:
        # The same owner session and serialized admission transaction hold W.
        # API/publisher presence keeps the global epoch, but cannot conceal a
        # complete worker outage. A late additional worker keeps the same W epoch.
        await connection.execute(
            select(func.pg_advisory_lock_shared(namespace, WORKER_PRESENCE_KEY))
        )
        exclusive = await connection.scalar(
            select(func.pg_try_advisory_lock(namespace, WORKER_PRESENCE_KEY))
        )
        if exclusive is not True:
            return
        await connection.execute(
            select(func.pg_advisory_xact_lock(namespace, FENCE_KEY))
        )
        await connection.execute(
            update(runtime_state)
            .where(runtime_state.c.singleton.is_(True))
            .values(
                worker_generation=func.coalesce(runtime_state.c.worker_generation, 0)
                + 1,
                worker_ready_at=func.clock_timestamp(),
            )
        )
        await connection.execute(
            select(func.pg_advisory_unlock(namespace, WORKER_PRESENCE_KEY))
        )

    async def validate(self, executor: AsyncSession | AsyncConnection) -> None:
        if not self._required:
            return  # Schema installation and pre-admission cache preparation.
        ticket = self.ticket
        await executor.execute(
            select(func.pg_advisory_xact_lock_shared(ticket.namespace, FENCE_KEY))
        )
        # A fresh statement after acquiring F sees the committed epoch. Combining
        # these into one statement could retain a pre-wait MVCC snapshot.
        valid = await executor.scalar(
            text("""
            SELECT EXISTS (
              SELECT 1 FROM mp_execution_runtime r
              JOIN pg_stat_activity a ON a.pid=:pid AND a.backend_start=:started
              JOIN pg_locks l ON l.pid=a.pid
              WHERE r.singleton=true AND r.generation=:generation
                AND l.locktype='advisory' AND l.granted AND l.mode='ShareLock'
                AND l.database=(SELECT oid FROM pg_database
                                WHERE datname=current_database())
                AND l.classid=CAST(:namespace AS oid)
                AND l.objid=CAST(:presence AS oid) AND l.objsubid=2
            )
        """),
            {
                "pid": ticket.owner_pid,
                "started": ticket.owner_started_at,
                "generation": ticket.generation,
                "namespace": ticket.namespace & 0xFFFFFFFF,
                "presence": PRESENCE_KEY,
            },
        )
        if valid is not True:
            self._mark_lost("owner presence or generation validation failed")
            raise RuntimeNotReadyError

    async def monitor(self) -> None:
        while self.ready:
            await asyncio.sleep(OWNER_PROBE_SECONDS)
            async with self._owner_lock:
                if not self.ready:
                    return
                connection = self._connection
                if connection is None or connection.invalidated or connection.closed:
                    self._mark_lost("owner connection unavailable")
                    return
                try:
                    async with asyncio.timeout(OWNER_PROBE_TIMEOUT_SECONDS):
                        async with connection.begin():
                            if self._deployment_ready is None:
                                await connection.execute(text("SELECT 1"))
                            elif not await self._deployment_ready(connection):
                                self._mark_lost("deployment admission closed")
                                return
                except TimeoutError:
                    self._mark_lost(
                        f"owner probe exceeded {OWNER_PROBE_TIMEOUT_SECONDS:g} seconds"
                    )
                    return
                except SQLAlchemyError as error:
                    self._mark_lost(f"owner probe failed ({type(error).__name__})")
                    return

    async def close(self) -> None:
        async with self._owner_lock:
            connection, ticket = self._connection, self._ticket
            self._connection = None
            self._ticket = None
            if connection is None:
                return
            try:
                if self._lost or connection.invalidated:
                    await connection.invalidate()
                elif ticket is not None:
                    async with connection.begin():
                        keys = (
                            (WORKER_PRESENCE_KEY, PRESENCE_KEY)
                            if self._worker
                            else (PRESENCE_KEY,)
                        )
                        for key in keys:
                            released = await connection.scalar(
                                select(
                                    func.pg_advisory_unlock_shared(
                                        ticket.namespace, key
                                    )
                                )
                            )
                            if released is not True:
                                await connection.invalidate()
                                break
            except SQLAlchemyError:
                await connection.invalidate()
            finally:
                await connection.close()
