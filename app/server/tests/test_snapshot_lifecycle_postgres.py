"""Real registry/access owners release their transaction references."""

from __future__ import annotations

import weakref
from typing import TYPE_CHECKING

import pytest

from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.orm.calculations.locking import is_read_operation, lock_calculations
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("rollback", [False, True])
def test_real_snapshots_release_and_next_operation_is_fresh(*, rollback: bool) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        registry = await harness.container.get(Registry)
        access = await harness.container.get(IAccessRepository)
        sessions: list[AsyncSession] = []
        operation_owners: list[weakref.ReferenceType[object]] = []

        async def operation() -> None:
            session = uow.session
            sessions.append(session)
            session.info["foreign"] = "preserved"
            await lock_calculations(session, shared=True)
            assert is_read_operation(session)
            catalogue = await registry.catalogue(session)
            assert await registry.catalogue(session) is catalogue
            state = await access.operation_state()
            assert await access.operation_state() is state
            graph = await registry.relations(session)
            assert await registry.relations(session) is graph
            operation_owners.extend(
                (weakref.ref(state), weakref.ref(registry.query_tables(session)))
            )
            if rollback:
                raise ValueError

        for _ in range(2):
            if rollback:
                with pytest.raises(ValueError, match=r"^$"):
                    await uow.execute(operation)
            else:
                await uow.execute(operation)
            assert sessions[-1].info == {"foreign": "preserved"}
            assert all(owner() is None for owner in operation_owners)

    run_identity_scenario(scenario)
