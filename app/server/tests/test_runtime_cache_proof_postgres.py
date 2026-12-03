"""Cache proof is current only after the calculation fence and within its UoW."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import event, select, text, update
from sqlalchemy.schema import DropTable

from mp_crm.core.identity.i_credential_repository import ICredentialRepository
from mp_crm.orm.access.operation_state import invalidate_access_state
from mp_crm.orm.cache_proof import RuntimeCacheProof, current_cache_proof
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.calculations.operation_locks import lock_record_operation
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.operation_scope import record_operation
from mp_crm.records.registry import Registry
from mp_crm.records.storage import publication_table
from tests.execution_support import ExpectedRollbackError
from tests.presentation_support import ENTITY, apply
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_proof_matches_authoritative_markers_and_invalidation_guards() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        registry = await harness.container.get(Registry)
        owner = RuntimeCacheProof(registry)
        await owner.prepare(harness.database.engine)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        saved: list[AsyncSession] = []

        async def operation() -> None:
            session = raw.session
            saved.append(session)
            await lock_calculations(session, shared=True)
            statements: list[str] = []

            def observe(
                _connection: object,
                _cursor: object,
                statement: str,
                _parameters: object,
                _context: object,
                _many: object,
            ) -> None:
                statements.append(statement)

            event.listen(
                harness.database.engine.sync_engine, "before_cursor_execute", observe
            )
            try:
                await owner.lock_administration(session, shared=True)
                proof = current_cache_proof(session)
                assert proof is not None
                assert len(statements) == 1
                assert "pg_advisory_xact_lock_shared" in statements[0]
                assert "mp_registry_publication" in statements[0]
                assert "mp_access_schema" in statements[0]
            finally:
                event.remove(
                    harness.database.engine.sync_engine,
                    "before_cursor_execute",
                    observe,
                )
            assert proof.metadata_stamp == await registry.publication_stamp(session)
            assert proof.policy_revision == await session.scalar(
                text("SELECT policy_revision FROM mp_access_schema")
            )
            invalidate_access_state(session)
            assert current_cache_proof(session) is None
            await owner.lock_administration(session, shared=True)
            assert current_cache_proof(session) is not None
            connection = await session.connection()
            invalidate_access_state(connection)
            assert current_cache_proof(session) is None
            await owner.lock_administration(session, shared=True)
            registry.invalidate(connection)
            assert current_cache_proof(session) is None

        await raw.execute(operation)
        assert current_cache_proof(saved[0]) is None

    run_identity_scenario(scenario)


def test_savepoint_and_outer_rollback_never_reuse_uncommitted_proof() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = RuntimeCacheProof(await harness.container.get(Registry))
        await owner.prepare(harness.database.engine)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        saved: list[AsyncSession] = []

        async def operation() -> None:
            session = raw.session
            saved.append(session)
            await lock_calculations(session)
            await owner.lock_administration(session, shared=False)
            original = current_cache_proof(session)
            assert original is not None
            nested = await session.begin_nested()
            await session.execute(
                text(
                    "UPDATE mp_access_schema SET policy_revision = policy_revision + 1"
                )
            )
            invalidate_access_state(session)
            await owner.lock_administration(session, shared=False)
            changed = current_cache_proof(session)
            assert changed is not None
            assert changed.policy_revision == original.policy_revision + 1
            await nested.rollback()
            assert current_cache_proof(session) is None
            await owner.lock_administration(session, shared=False)
            assert current_cache_proof(session) == original
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await raw.execute(operation)
        assert current_cache_proof(saved[0]) is None

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    "mode", ["unprepared", "missing", "incompatible", "empty", "bad_revision"]
)
def test_missing_or_invalid_marker_falls_back_without_aborting_transaction(
    mode: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = RuntimeCacheProof(await harness.container.get(Registry))
        if mode in {"missing", "incompatible"}:
            async with harness.database.engine.begin() as connection:
                await connection.execute(DropTable(publication_table))
                if mode == "incompatible":
                    await connection.execute(
                        text("CREATE TABLE mp_registry_publication (unexpected text)")
                    )
        if mode != "unprepared":
            await owner.prepare(harness.database.engine)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)

        async def operation() -> None:
            await lock_calculations(raw.session)
            if mode == "empty":
                await raw.session.execute(publication_table.delete())
            if mode == "bad_revision":
                await raw.session.execute(
                    text("UPDATE mp_access_schema SET schema_revision = 999")
                )
            await owner.lock_administration(raw.session, shared=False)
            assert current_cache_proof(raw.session) is None
            assert await raw.session.scalar(select(1)) == 1

        await raw.execute(operation)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("rollback", [False, True])
def test_waiting_reader_observes_publication_and_policy_after_calc_fence(
    *, rollback: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = RuntimeCacheProof(await harness.container.get(Registry))
        await owner.prepare(harness.database.engine)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        reader_pid: asyncio.Future[int] = asyncio.get_running_loop().create_future()

        async def reader() -> tuple[int, int]:
            async def operation() -> tuple[int, int]:
                pid = await raw.session.scalar(text("SELECT pg_backend_pid()"))
                reader_pid.set_result(int(pid))
                await lock_calculations(raw.session, shared=True)
                await owner.lock_administration(raw.session, shared=True)
                proof = current_cache_proof(raw.session)
                assert proof is not None
                return proof.metadata_stamp.generation, proof.policy_revision

            return await raw.execute(operation)

        async with harness.database.engine.begin() as writer:
            await lock_calculations(writer)
            new_generation = await writer.scalar(
                update(publication_table)
                .values(generation=publication_table.c.generation + 1)
                .returning(publication_table.c.generation)
            )
            new_policy = await writer.scalar(
                text(
                    "UPDATE mp_access_schema SET policy_revision = policy_revision + 1 "
                    "RETURNING policy_revision"
                )
            )
            pending = asyncio.create_task(reader())
            pid = await reader_pid
            async with harness.database.engine.connect() as monitor:
                for _ in range(100):
                    waiting = await monitor.scalar(
                        text(
                            "SELECT wait_event_type = 'Lock' FROM pg_stat_activity "
                            "WHERE pid = :pid"
                        ),
                        {"pid": pid},
                    )
                    if waiting:
                        break
                    await asyncio.sleep(0.01)
                else:
                    pytest.fail("Reader did not wait on the calculation fence")
            assert not pending.done()
            if rollback:
                await writer.rollback()
        assert isinstance(new_generation, int)
        assert isinstance(new_policy, int)
        assert await pending == (
            new_generation - int(rollback),
            new_policy - int(rollback),
        )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("path", ["credential", "scoped"])
@pytest.mark.parametrize("read", [False, True])
def test_existing_lock_adapters_capture_proof_after_calculation_fence(
    path: str, *, read: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply(harness)
        registry = await harness.container.get(Registry)
        owner = await harness.container.get(RuntimeCacheProof)
        await owner.prepare(harness.database.engine)
        credentials = await harness.container.get(ICredentialRepository)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        statements: list[str] = []

        def observe(
            _connection: object,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: object,
            _many: object,
        ) -> None:
            statements.append(statement)

        async def operation() -> None:
            if path == "credential":
                await lock_calculations(raw.session, shared=read)
                await credentials.lock_administration()
            else:
                with record_operation(frozenset({ENTITY})):
                    assert await lock_record_operation(
                        raw.session, registry, read=read, cache_proof=owner
                    )
            assert current_cache_proof(raw.session) is not None

        event.listen(
            harness.database.engine.sync_engine, "before_cursor_execute", observe
        )
        try:
            await raw.execute(operation)
        finally:
            event.remove(
                harness.database.engine.sync_engine, "before_cursor_execute", observe
            )
        proof_index = next(
            index
            for index, sql in enumerate(statements)
            if "json_agg" in sql and "mp_registry_publication" in sql
        )
        assert proof_index > 0
        assert "pg_advisory_xact_lock" in statements[proof_index - 1]
        assert "mp_registry_publication" not in statements[proof_index - 1]

    run_identity_scenario(scenario)
