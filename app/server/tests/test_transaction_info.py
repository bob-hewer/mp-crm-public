"""Transaction state is released without relying on cyclic garbage collection."""

import asyncio
import gc
import weakref
from typing import Literal

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from mp_crm.core.contracts import NestedOperationFailedError
from mp_crm.orm.transaction_info import set_transaction_info
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork


class Payload:
    def __init__(self, transaction: object) -> None:
        self.transaction = transaction


@pytest.mark.parametrize("outcome", ["success", "rollback", "nested", "cancel"])
def test_outer_uow_releases_owned_graph(
    outcome: Literal["success", "rollback", "nested", "cancel"],
) -> None:
    async def scenario() -> None:
        uow = SqlAlchemyUnitOfWork(async_sessionmaker(autobegin=False))
        refs: list[weakref.ReferenceType[object]] = []

        async def fail() -> None:
            raise ValueError

        async def operation() -> None:
            session = uow.session
            payload = Payload(session.sync_session.get_transaction())
            refs.extend((weakref.ref(payload), weakref.ref(session.sync_session)))
            set_transaction_info(session, "test-owned", payload)
            if outcome == "rollback":
                raise ValueError
            if outcome == "cancel":
                raise asyncio.CancelledError
            if outcome == "nested":
                with pytest.raises(ValueError, match=r"^$"):
                    await uow.execute(fail)

        expected = {
            "rollback": ValueError,
            "nested": NestedOperationFailedError,
            "cancel": asyncio.CancelledError,
        }
        for _ in range(10):
            if outcome == "success":
                await uow.execute(operation)
            else:
                with pytest.raises(expected[outcome]):
                    await uow.execute(operation)
        assert all(reference() is None for reference in refs)

    enabled = gc.isenabled()
    gc.disable()
    try:
        asyncio.run(scenario())
    finally:
        if enabled:
            gc.enable()


def test_reused_session_and_nested_transactions_preserve_foreign_info() -> None:
    async def scenario() -> None:
        async with AsyncSession(autobegin=False) as session:
            foreign = object()
            session.info["foreign"] = foreign
            for _ in range(2):
                async with session.begin():
                    assert session.info == {"foreign": foreign}
                    payload = Payload(session.sync_session.get_transaction())
                    set_transaction_info(session, "owned", payload)
                    async with session.begin_nested():
                        assert session.info["owned"] is payload
                    assert session.info["owned"] is payload
                    with pytest.raises(ValueError, match=r"^$"):
                        async with session.begin_nested():
                            raise ValueError
                    assert session.info["owned"] is payload
                assert session.info == {"foreign": foreign}
            with pytest.raises(RuntimeError, match="active transaction"):
                set_transaction_info(session, "owned", foreign)

    asyncio.run(scenario())
