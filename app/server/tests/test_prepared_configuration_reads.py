"""Prepared configuration reads cannot acquire a database connection incidentally."""

import asyncio

import pytest
from sqlalchemy.exc import UnboundExecutionError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from mp_crm.core.access.operation_state import (
    AccessOperationState,
    prepared_access_scope,
)
from mp_crm.core.execution.live_receipts import collect_live_receipts
from mp_crm.core.execution.profiling import request_profile
from mp_crm.core.execution.subscriptions import SubscriptionRegistry
from mp_crm.orm.calculations.locking import is_read_operation
from mp_crm.orm.execution.journal import TransactionJournal
from mp_crm.orm.execution.unit_of_work import ExecutionUnitOfWork
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.operation_scope import record_operation


def test_ready_configuration_read_needs_no_engine_even_with_instrumentation() -> None:
    async def scenario() -> None:
        # Any attempted SQL or connection acquisition fails without an engine.
        raw = SqlAlchemyUnitOfWork(async_sessionmaker(class_=AsyncSession))
        journal = TransactionJournal(raw, SubscriptionRegistry())
        uow = ExecutionUnitOfWork(raw, journal)

        async def read() -> str:
            assert is_read_operation(raw.session)
            return "prepared"

        with (
            record_operation(frozenset()),
            prepared_access_scope(AccessOperationState()),
            request_profile() as profile,
            collect_live_receipts() as receipts,
        ):
            assert await uow.execute(read, read=True) == "prepared"
            assert not profile.sql
            assert not receipts

        # Merely labelling a request configuration-only cannot bypass the old
        # authority/fencing path unless authentication supplied a prepared state.
        with record_operation(frozenset()), pytest.raises(UnboundExecutionError):
            await uow.execute(read, read=True)

    asyncio.run(scenario())
