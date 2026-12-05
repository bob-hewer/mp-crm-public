"""Decorate, never replace, the accepted SQLAlchemy commit/rollback boundary."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

from mp_crm.core.access.operation_state import prepared_operation_state
from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.execution.changes import Change, ChangeBuffer
from mp_crm.core.execution.context import ensure_context
from mp_crm.core.execution.live_receipts import (
    collecting_live_receipts,
    committed_live_receipt,
)
from mp_crm.core.execution.transaction_wait import transaction_wait_seconds
from mp_crm.orm.calculations.locking import lock_calculations, set_operation_mode
from mp_crm.orm.calculations.operation_locks import lock_record_operation
from mp_crm.orm.execution.observer import BUFFER_KEY, buffer_for
from mp_crm.orm.field_editing import discard_field_releases, flush_field_releases
from mp_crm.orm.live_updates import current_live_receipt
from mp_crm.records.operation_scope import (
    IDENTITY_OBJECTS,
    operation_target,
    record_roots,
)
from mp_crm.records.publication_context import (
    MetadataPublicationChangedError,
    required_metadata_stamp,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from mp_crm.core.contracts import TransactionOperation
    from mp_crm.core.execution.i_commit_observer import ICommitObserver
    from mp_crm.orm.cache_proof import RuntimeCacheProof
    from mp_crm.orm.execution.journal import TransactionJournal
    from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
    from mp_crm.records.models import AppliedPublicationStamp
    from mp_crm.records.registry import Registry

_PUBLICATION_WAIT_SECONDS = 5


class _RetryPublicationPrologueError(Exception):
    """Only the untouched, outer-owned transaction prologue can request retry."""


def _configuration_only(*, read: bool) -> bool:
    return (
        read
        and record_roots() == frozenset()
        and prepared_operation_state() is not None
    )


class ExecutionUnitOfWork:
    def __init__(
        self,
        delegate: SqlAlchemyUnitOfWork,
        journal: TransactionJournal,
        observer: ICommitObserver | None = None,
        *,
        registry: Registry | None = None,
        cache_proof: RuntimeCacheProof | None = None,
    ) -> None:
        self._delegate = delegate
        self._journal = journal
        self._observer = observer
        self._registry = registry
        self._cache_proof = cache_proof
        self._publication: Callable[[tuple[Change, ...]], Awaitable[None]] | None = None

    def configure_publication(
        self, changed: Callable[[tuple[Change, ...]], Awaitable[None]]
    ) -> None:
        self._publication = changed

    async def _outer_publication(
        self, *, read: bool, owns_boundary: bool, deadline: float
    ) -> AppliedPublicationStamp | None:
        if (
            not owns_boundary
            or self._registry is None
            or _configuration_only(read=read)
        ):
            return None
        try:
            # Precede optional profiling's eager pool checkout in the raw
            # delegate, so a waiting writer cannot occupy publisher capacity.
            async with asyncio.timeout_at(deadline):
                return await self._registry.operation_publication(wait=True)
        except TimeoutError as error:
            raise ConfigurationUnavailableError from error

    async def _acquire_fences(self, *, read: bool) -> None:
        session = self._delegate.session
        if self._registry is None or not await lock_record_operation(
            session, self._registry, read=read, cache_proof=self._cache_proof
        ):
            await lock_calculations(session, shared=read)

    async def _prepare_transaction(
        self,
        *,
        read: bool,
        owns_boundary: bool,
        deadline: float,
        stamp: AppliedPublicationStamp | None,
    ) -> None:
        session = self._delegate.session
        if _configuration_only(read=read):
            set_operation_mode(session, read=True)
            return
        try:
            async with asyncio.timeout_at(deadline):
                if self._registry is not None:
                    if not owns_boundary:
                        stamp = await self._registry.operation_publication(wait=False)
                    self._registry.bind_operation_publication(session, stamp)
            if stamp is None:
                # Preserve the standalone PostgreSQL fence and timeout contracts.
                await self._acquire_fences(read=read)
            else:
                async with asyncio.timeout_at(deadline):
                    await self._acquire_fences(read=read)
                    if self._registry is not None:
                        await self._registry.verify_operation_publication(stamp)
        except TimeoutError as error:
            raise ConfigurationUnavailableError from error
        except MetadataPublicationChangedError:
            if owns_boundary and required_metadata_stamp() is None:
                raise _RetryPublicationPrologueError from None
            raise

    async def execute[T](
        self, operation: TransactionOperation[T], *, read: bool = False
    ) -> T:
        committed_changes: tuple[Change, ...] = ()
        owns_boundary = not self._delegate.in_operation
        deadline = asyncio.get_running_loop().time() + transaction_wait_seconds(
            _PUBLICATION_WAIT_SECONDS
        )
        stamp = None

        async def protected() -> T:
            nonlocal committed_changes
            session = self._delegate.session
            if buffer_for(session) is not None:
                return await operation()
            with ensure_context():
                await self._prepare_transaction(
                    read=read,
                    owns_boundary=owns_boundary,
                    deadline=deadline,
                    stamp=stamp,
                )
                buffer = ChangeBuffer()
                session.info[BUFFER_KEY] = buffer
                try:
                    result = await operation()
                    self._delegate.ensure_committable()
                    await self._journal.flush(buffer)
                    await flush_field_releases(session)
                    committed_changes = buffer.entries()
                    receipt = (
                        current_live_receipt(await session.connection())
                        if committed_changes and collecting_live_receipts()
                        else None
                    )
                    if receipt is not None:

                        async def remember_receipt() -> None:
                            committed_live_receipt(receipt)

                        self._delegate.defer_after_success(remember_receipt)
                    return result
                finally:
                    session.info.pop(BUFFER_KEY, None)
                    discard_field_releases(session)

        while True:
            try:
                stamp = await self._outer_publication(
                    read=read, owns_boundary=owns_boundary, deadline=deadline
                )
                roots = record_roots()
                snapshot = bool(
                    read
                    and owns_boundary
                    and self._registry is not None
                    and roots
                    and not roots & IDENTITY_OBJECTS
                    and operation_target() is None
                )
                result = await self._delegate.execute(
                    protected, read=read, snapshot=snapshot
                )
                break
            except _RetryPublicationPrologueError as error:
                if asyncio.get_running_loop().time() >= deadline:
                    raise ConfigurationUnavailableError from error
                await asyncio.sleep(0.025)
        if committed_changes and self._publication is not None:
            await self._publication(committed_changes)
        if committed_changes and self._observer is not None:
            self._observer.after_commit(committed_changes)
        return result
