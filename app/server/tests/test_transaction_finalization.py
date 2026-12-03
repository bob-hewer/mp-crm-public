"""Exercise real UoW/session boundaries without issuing PostgreSQL statements."""

from __future__ import annotations

import asyncio
from contextlib import suppress
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import event
from sqlalchemy.ext.asyncio import async_sessionmaker

from mp_crm.core.contracts import (
    ConcurrentUnitOfWorkError,
    InactiveUnitOfWorkError,
    NestedOperationFailedError,
)
from mp_crm.core.execution.subscriptions import SubscriptionRegistry
from mp_crm.orm.execution.journal import TransactionJournal
from mp_crm.orm.execution.observer import BUFFER_KEY
from mp_crm.orm.execution.unit_of_work import ExecutionUnitOfWork
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession
    from sqlalchemy.orm import Session

    from mp_crm.core.execution.changes import Change, ChangeBuffer


class NullObserver:
    def after_commit(self, changes: tuple[Change, ...]) -> None:
        pass


class DeliberateFailureError(RuntimeError):
    """Test failure whose original identity must be preserved."""


class RecordingJournal(TransactionJournal):
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        super().__init__(uow, SubscriptionRegistry())
        self.calls = 0
        self.fail = False

    async def flush(self, buffer: ChangeBuffer) -> None:
        self.calls += 1
        if self.fail:
            raise DeliberateFailureError
        # An empty real buffer emits no SQL. Access to the real UoW still checks
        # ownership and rollback-only state before persist_changes is entered.
        await super().flush(buffer)


async def _no_database_lock(_session: AsyncSession, *, shared: bool = False) -> None:
    """These tests check finalization, not PostgreSQL advisory locks."""
    del shared


@pytest.fixture
def transaction(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal]:
    monkeypatch.setattr(
        "mp_crm.orm.execution.unit_of_work.lock_calculations", _no_database_lock
    )
    raw = SqlAlchemyUnitOfWork(async_sessionmaker(autobegin=False))
    journal = RecordingJournal(raw)
    return raw, ExecutionUnitOfWork(raw, journal, NullObserver()), journal


def test_caught_nested_failure_skips_journal_and_keeps_expected_error(
    transaction: tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal],
) -> None:
    raw, uow, journal = transaction

    async def scenario() -> None:
        sessions: list[AsyncSession] = []

        async def nested() -> None:
            raise DeliberateFailureError

        async def outer() -> None:
            sessions.append(raw.session)
            with suppress(DeliberateFailureError):
                await uow.execute(nested)

        with pytest.raises(NestedOperationFailedError):
            await uow.execute(outer)
        assert journal.calls == 0
        assert BUFFER_KEY not in sessions[0].info
        assert not sessions[0].in_transaction()
        with pytest.raises(InactiveUnitOfWorkError):
            raw.ensure_committable()

        async def fresh() -> str:
            raw.ensure_committable()
            return "fresh transaction"

        assert await uow.execute(fresh) == "fresh transaction"
        assert journal.calls == 1

    asyncio.run(scenario())


def test_successful_nested_commands_flush_only_at_outer_boundary(
    transaction: tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal],
) -> None:
    raw, uow, journal = transaction

    async def scenario() -> None:
        sessions: list[AsyncSession] = []

        async def nested() -> str:
            assert raw.session is sessions[0]
            return "nested"

        async def outer() -> str:
            sessions.append(raw.session)
            value = await uow.execute(nested)
            assert journal.calls == 0
            return value

        assert await uow.execute(outer) == "nested"
        assert journal.calls == 1
        assert BUFFER_KEY not in sessions[0].info
        assert not sessions[0].in_transaction()

    asyncio.run(scenario())


def test_original_operation_failure_is_not_reclassified(
    transaction: tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal],
) -> None:
    _raw, uow, journal = transaction
    original = DeliberateFailureError()

    async def failing() -> None:
        raise original

    with pytest.raises(DeliberateFailureError) as caught:
        asyncio.run(uow.execute(failing))
    assert caught.value is original
    assert journal.calls == 0


def test_cancellation_is_not_reclassified_or_journaled(
    transaction: tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal],
) -> None:
    _raw, uow, journal = transaction

    async def cancelled() -> None:
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(uow.execute(cancelled))
    assert journal.calls == 0


def test_committable_guard_rejects_cross_task_access(
    transaction: tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal],
) -> None:
    raw, uow, journal = transaction

    async def scenario() -> None:
        async def child() -> None:
            raw.ensure_committable()

        async def outer() -> None:
            with pytest.raises(ConcurrentUnitOfWorkError):
                await asyncio.create_task(child())
            raw.ensure_committable()

        await uow.execute(outer)
        assert journal.calls == 1

    asyncio.run(scenario())


def test_journal_failure_rolls_back_and_next_operation_is_usable(
    transaction: tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal],
) -> None:
    raw, uow, journal = transaction

    async def scenario() -> None:
        sessions: list[AsyncSession] = []

        async def operation() -> str:
            sessions.append(raw.session)
            return "ok"

        journal.fail = True
        with pytest.raises(DeliberateFailureError):
            await uow.execute(operation)
        assert not sessions[0].in_transaction()
        assert BUFFER_KEY not in sessions[0].info
        journal.fail = False
        assert await uow.execute(operation) == "ok"
        assert sessions[0] is not sessions[1]

    asyncio.run(scenario())


def test_after_success_runs_after_commit_outside_session_once(
    transaction: tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal],
) -> None:
    raw, uow, journal = transaction

    async def scenario() -> None:
        order: list[str] = []
        sessions: list[AsyncSession] = []

        async def callback() -> None:
            assert journal.calls == 1
            assert not sessions[0].in_transaction()
            with pytest.raises(InactiveUnitOfWorkError):
                _ = raw.session
            order.append("callback")

        async def nested() -> None:
            raw.defer_after_success(callback)
            assert order == []

        async def outer() -> str:
            session = raw.session
            sessions.append(session)

            def committed(_session: Session) -> None:
                order.append("commit")

            event.listen(session.sync_session, "after_commit", committed)
            await uow.execute(nested)
            assert order == []
            return "result"

        assert await uow.execute(outer) == "result"
        assert order == ["commit", "callback"]
        await uow.execute(lambda: asyncio.sleep(0))
        assert order == ["commit", "callback"]

    asyncio.run(scenario())


@pytest.mark.parametrize("failure", ["operation", "nested", "journal", "cancel"])
def test_after_success_is_discarded_on_failed_outer_transaction(
    transaction: tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal],
    failure: str,
) -> None:
    raw, uow, journal = transaction

    async def scenario() -> None:
        calls: list[str] = []

        async def callback() -> None:
            calls.append("callback")

        async def nested() -> None:
            raise DeliberateFailureError

        async def outer() -> None:
            raw.defer_after_success(callback)
            if failure == "operation":
                raise DeliberateFailureError
            if failure == "nested":
                with suppress(DeliberateFailureError):
                    await uow.execute(nested)
            if failure == "journal":
                journal.fail = True
            if failure == "cancel":
                raise asyncio.CancelledError

        expected = {
            "operation": DeliberateFailureError,
            "nested": NestedOperationFailedError,
            "journal": DeliberateFailureError,
            "cancel": asyncio.CancelledError,
        }[failure]
        with pytest.raises(expected):
            await uow.execute(outer)
        assert calls == []
        journal.fail = False
        await uow.execute(lambda: asyncio.sleep(0))
        assert calls == []

    asyncio.run(scenario())


def test_after_success_registration_requires_current_owned_committable_state(
    transaction: tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal],
) -> None:
    raw, uow, _journal = transaction

    async def scenario() -> None:
        async def callback() -> None:
            pass

        with pytest.raises(InactiveUnitOfWorkError):
            raw.defer_after_success(callback)

        async def child() -> None:
            raw.defer_after_success(callback)

        async def failing() -> None:
            raise DeliberateFailureError

        async def outer() -> None:
            with pytest.raises(ConcurrentUnitOfWorkError):
                await asyncio.create_task(child())
            with suppress(DeliberateFailureError):
                await uow.execute(failing)
            with pytest.raises(NestedOperationFailedError):
                raw.defer_after_success(callback)

        with pytest.raises(NestedOperationFailedError):
            await uow.execute(outer)

    asyncio.run(scenario())


def test_callback_defect_preserves_identity_and_marks_completed_commit(
    transaction: tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal],
) -> None:
    raw, uow, journal = transaction
    original = DeliberateFailureError()

    async def callback() -> None:
        raise original

    async def outer() -> None:
        raw.defer_after_success(callback)

    with pytest.raises(DeliberateFailureError) as caught:
        asyncio.run(uow.execute(outer))
    assert caught.value is original
    assert journal.calls == 1
    assert "commit was not rolled back" in original.__notes__[0]


def test_commit_failure_does_not_execute_after_success(
    transaction: tuple[SqlAlchemyUnitOfWork, ExecutionUnitOfWork, RecordingJournal],
) -> None:
    raw, uow, _journal = transaction
    original = DeliberateFailureError()

    async def scenario() -> None:
        calls: list[str] = []

        async def callback() -> None:
            calls.append("callback")

        def failing_commit(_session: Session) -> None:
            raise original

        async def outer() -> None:
            event.listen(raw.session.sync_session, "before_commit", failing_commit)
            raw.defer_after_success(callback)

        with pytest.raises(DeliberateFailureError) as caught:
            await uow.execute(outer)
        assert caught.value is original
        assert calls == []
        await uow.execute(lambda: asyncio.sleep(0))
        assert calls == []

    asyncio.run(scenario())
