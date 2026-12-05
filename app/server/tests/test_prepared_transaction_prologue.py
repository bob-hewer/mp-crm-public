"""Prepared prologue retries never replay commands or own an ambient rollback."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker

from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.contracts import NestedOperationFailedError
from mp_crm.core.execution.profiling import request_profile
from mp_crm.core.execution.transaction_wait import extended_transaction_wait
from mp_crm.orm.execution import unit_of_work
from mp_crm.orm.execution.unit_of_work import ExecutionUnitOfWork
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.publication_context import (
    MetadataPublicationChangedError,
    metadata_publication_scope,
)
from mp_crm.records.registry import Registry
from tests.test_transaction_finalization import RecordingJournal

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

_STAMP = AppliedPublicationStamp(1, "a" * 64, "b" * 64)


class ReadyRegistry(Registry):
    """Controlled source readiness; actual transaction pin/cleanup stays unchanged."""

    def __init__(self) -> None:
        super().__init__()
        self.available = asyncio.Event()
        self.available.set()
        self.entered = asyncio.Event()
        self.waits: list[bool] = []
        self.failures = 0
        self.always_changes = False

    async def operation_publication(
        self, *, wait: bool
    ) -> AppliedPublicationStamp | None:
        self.waits.append(wait)
        self.entered.set()
        if not wait and not self.available.is_set():
            raise MetadataPublicationChangedError
        await self.available.wait()
        return _STAMP

    async def verify_operation_publication(
        self, stamp: AppliedPublicationStamp | None
    ) -> None:
        assert stamp == _STAMP
        if self.failures or self.always_changes:
            self.failures = max(0, self.failures - 1)
            raise MetadataPublicationChangedError


@pytest.fixture
def prepared_transaction(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[
    SqlAlchemyUnitOfWork,
    ExecutionUnitOfWork,
    RecordingJournal,
    ReadyRegistry,
    list[AsyncSession],
]:
    fenced: list[AsyncSession] = []

    async def acquire(session: AsyncSession, *, shared: bool = False) -> None:
        del shared
        fenced.append(session)

    monkeypatch.setattr(unit_of_work, "lock_calculations", acquire)
    raw = SqlAlchemyUnitOfWork(async_sessionmaker(autobegin=False))
    registry = ReadyRegistry()
    journal = RecordingJournal(raw)
    uow = ExecutionUnitOfWork(raw, journal, registry=registry)
    return raw, uow, journal, registry, fenced


def test_pre_operation_change_releases_the_whole_attempt_before_retry(
    prepared_transaction: tuple[
        SqlAlchemyUnitOfWork,
        ExecutionUnitOfWork,
        RecordingJournal,
        ReadyRegistry,
        list[AsyncSession],
    ],
) -> None:
    raw, uow, journal, registry, fenced = prepared_transaction
    registry.failures = 1
    calls = 0

    async def command() -> str:
        nonlocal calls
        calls += 1
        return "committed"

    async def scenario() -> None:
        assert await uow.execute(command) == "committed"
        assert registry.waits == [True, True]
        assert len(fenced) == len(registry.waits)
        assert fenced[0] is not fenced[1]
        assert all(not session.info for session in fenced)
        assert not raw.in_operation

    asyncio.run(scenario())
    assert calls == 1
    assert journal.calls == 1


def test_callback_publication_error_is_never_replayed(
    prepared_transaction: tuple[
        SqlAlchemyUnitOfWork,
        ExecutionUnitOfWork,
        RecordingJournal,
        ReadyRegistry,
        list[AsyncSession],
    ],
) -> None:
    raw, uow, journal, registry, _ = prepared_transaction
    calls = 0

    async def command() -> None:
        nonlocal calls
        calls += 1
        raise MetadataPublicationChangedError

    with pytest.raises(MetadataPublicationChangedError):
        asyncio.run(uow.execute(command))
    assert calls == 1
    assert registry.waits == [True]
    assert journal.calls == 0
    assert not raw.in_operation


def test_ambient_raw_transaction_never_waits_or_retries_its_outer_boundary(
    prepared_transaction: tuple[
        SqlAlchemyUnitOfWork,
        ExecutionUnitOfWork,
        RecordingJournal,
        ReadyRegistry,
        list[AsyncSession],
    ],
) -> None:
    raw, uow, journal, registry, fenced = prepared_transaction
    registry.available.clear()
    calls = 0

    async def command() -> None:
        nonlocal calls
        calls += 1

    async def outer() -> None:
        with pytest.raises(MetadataPublicationChangedError):
            await uow.execute(command)

    with pytest.raises(NestedOperationFailedError):
        asyncio.run(raw.execute(outer))
    assert registry.waits == [False]
    assert calls == 0
    assert journal.calls == 0
    assert not fenced


def test_profiled_readiness_wait_does_not_checkout_a_connection_and_can_cancel(
    prepared_transaction: tuple[
        SqlAlchemyUnitOfWork,
        ExecutionUnitOfWork,
        RecordingJournal,
        ReadyRegistry,
        list[AsyncSession],
    ],
) -> None:
    raw, uow, journal, registry, fenced = prepared_transaction
    registry.available.clear()
    calls = 0

    async def command() -> None:
        nonlocal calls
        calls += 1

    async def scenario() -> None:
        with request_profile() as profile:
            task = asyncio.create_task(uow.execute(command))
            await asyncio.wait_for(registry.entered.wait(), timeout=1)
            assert not raw.in_operation
            assert not task.done()  # A DB checkout would fail: sessions are unbound.
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert not profile.sql

    asyncio.run(scenario())
    assert calls == 0
    assert journal.calls == 0
    assert not fenced


def test_repeated_changes_share_one_prologue_deadline(
    monkeypatch: pytest.MonkeyPatch,
    prepared_transaction: tuple[
        SqlAlchemyUnitOfWork,
        ExecutionUnitOfWork,
        RecordingJournal,
        ReadyRegistry,
        list[AsyncSession],
    ],
) -> None:
    raw, uow, journal, registry, _ = prepared_transaction
    registry.always_changes = True
    monkeypatch.setattr(unit_of_work, "_PUBLICATION_WAIT_SECONDS", 0.055)
    calls = 0

    async def command() -> None:
        nonlocal calls
        calls += 1

    async def scenario() -> None:
        with pytest.raises(ConfigurationUnavailableError):
            await asyncio.wait_for(uow.execute(command), timeout=1)

    asyncio.run(scenario())
    assert len(registry.waits) > 1
    assert calls == 0
    assert journal.calls == 0
    assert not raw.in_operation


def test_actor_pinned_change_returns_to_authentication_owner_without_local_retry(
    prepared_transaction: tuple[
        SqlAlchemyUnitOfWork,
        ExecutionUnitOfWork,
        RecordingJournal,
        ReadyRegistry,
        list[AsyncSession],
    ],
) -> None:
    _, uow, journal, registry, _ = prepared_transaction
    registry.always_changes = True

    async def command() -> None:
        pytest.fail("command must not start under a changed actor binding")

    with (
        metadata_publication_scope(_STAMP),
        pytest.raises(MetadataPublicationChangedError),
    ):
        asyncio.run(uow.execute(command))
    assert registry.waits == [True]
    assert journal.calls == 0


def test_extended_wait_preserves_ordinary_request_deadline(
    monkeypatch: pytest.MonkeyPatch,
    prepared_transaction: tuple[
        SqlAlchemyUnitOfWork,
        ExecutionUnitOfWork,
        RecordingJournal,
        ReadyRegistry,
        list[AsyncSession],
    ],
) -> None:
    _, uow, journal, registry, _ = prepared_transaction
    registry.available.clear()
    monkeypatch.setattr(unit_of_work, "_PUBLICATION_WAIT_SECONDS", 0.05)

    async def command() -> str:
        return "committed"

    async def scenario() -> None:
        with extended_transaction_wait():
            extended = asyncio.create_task(uow.execute(command))

        try:
            await asyncio.wait_for(registry.entered.wait(), timeout=2)

            with pytest.raises(ConfigurationUnavailableError):
                await asyncio.wait_for(uow.execute(command), timeout=2)

            assert not extended.done()
            registry.available.set()
            assert await asyncio.wait_for(extended, timeout=2) == "committed"
        finally:
            registry.available.set()
            if not extended.done():
                extended.cancel()
            await asyncio.gather(extended, return_exceptions=True)

    asyncio.run(scenario())
    assert journal.calls == 1
