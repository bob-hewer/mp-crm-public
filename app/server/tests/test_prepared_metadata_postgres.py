"""Publication/startup prepare metadata; fenced requests only consume ready results."""

from __future__ import annotations

import asyncio
import os
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest
from pydantic import SecretStr
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.cache.shared import SharedCache
from mp_crm.orm.cache_proof import RuntimeCacheProof
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.records.definitions import parse_definition
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from tests.test_identity_postgres import run_identity_scenario
from tests.test_registry_publication_stamp_postgres import document, publish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


async def read(
    h: IdentityHarness, registry: Registry, proof: RuntimeCacheProof
) -> bool:
    async with AsyncSession(h.database.engine) as session:
        await lock_calculations(session, shared=True)
        await proof.lock_administration(session, shared=True)
        value = await registry.get(session, "Prepared")
        assert (await registry.relations(session)) is not None
        return value.field("name").required


def test_ready_graph_is_shared_without_copy_and_old_generation_stays_immutable() -> (
    None
):
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Prepared"),))
        registry = Registry()
        registry.configure_metadata_cache(None)
        await registry.warm(h.database.engine)
        stamp = registry.ready_stamp
        assert stamp is not None
        original = await registry.copy_prepared(stamp)
        assert original is not None
        with (
            patch(
                "mp_crm.records.catalogue_cache.freeze_native",
                side_effect=AssertionError,
            ),
            patch(
                "mp_crm.records.registry.asyncio.to_thread", side_effect=AssertionError
            ),
        ):
            results = await asyncio.gather(
                *(registry.copy_prepared(stamp) for _ in range(100))
            )
            assert all(item is original for item in results)
        with pytest.raises(TypeError, match="immutable"):
            original.objects["Prepared"].field("name").config["unexpected"] = True
        await publish(h, (document("Prepared", required=False),))
        await registry.warm(h.database.engine)
        current_stamp = registry.ready_stamp
        assert current_stamp is not None
        assert current_stamp != stamp
        current = await registry.copy_prepared(current_stamp)
        assert current is not None
        assert current is not original
        assert not current.objects["Prepared"].field("name").required
        assert original.objects["Prepared"].field("name").required
        assert await registry.copy_prepared(stamp) is None
        await registry.close()

    run_identity_scenario(scenario)


def test_ready_reads_do_not_compile_or_fill_and_wait_for_publication_worker() -> None:
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Prepared"),))
        registry = Registry()
        registry.configure_metadata_cache(None)
        proof = RuntimeCacheProof(registry)
        await proof.prepare(h.database.engine)
        await registry.warm(h.database.engine)
        first_stamp = registry.ready_stamp
        with (
            patch.object(CalculationCatalogue, "__init__", side_effect=AssertionError),
            patch.object(
                Registry, "definition_from_snapshot", side_effect=AssertionError
            ),
        ):
            assert await read(h, registry, proof)
            assert await read(h, registry, proof)
        await publish(h, (document("Prepared", required=False),))
        pending = asyncio.create_task(read(h, registry, proof))
        await asyncio.sleep(0.05)
        assert not pending.done()
        assert registry.ready_stamp == first_stamp
        await registry.warm(h.database.engine)
        assert not await pending
        assert registry.ready_stamp != first_stamp

    run_identity_scenario(scenario)


def test_second_process_owner_restores_prepared_redis_without_any_compilation() -> None:
    redis_url = _REDIS_URL
    if redis_url is None:
        pytest.skip("MP_CRM_TEST_REDIS_URL must name disposable Redis")

    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Prepared"),))
        backend = RedisCacheBackend(
            h.settings.model_copy(update={"cache_redis_url": SecretStr(redis_url)})
        )
        cache = SharedCache(backend, "prepared-" + uuid4().hex, 1)
        first, second = Registry(), Registry()
        first.configure_metadata_cache(cache)
        second.configure_metadata_cache(cache)
        try:
            await first.warm(h.database.engine)
            first_renewal = await first.republish_prepared()
            assert first_renewal is not None
            assert first_renewal[1]
            proof = RuntimeCacheProof(second)
            await proof.prepare(h.database.engine)
            with (
                patch.object(
                    CalculationCatalogue, "__init__", side_effect=AssertionError
                ),
                patch.object(
                    Registry, "definition_from_snapshot", side_effect=AssertionError
                ),
            ):
                await second.warm(h.database.engine)
                assert second.ready_stamp == first.ready_stamp
                assert await read(h, second, proof)
                # Redis loss cannot change correctness or trigger source work.
                await cache.invalidate(first_renewal[0])
                assert await read(h, second, proof)
                renewed = await second.republish_prepared()
                assert renewed is not None
                assert renewed[1]
            await cache.invalidate(first_renewal[0])
        finally:
            await backend.close()

    run_identity_scenario(scenario)


def test_rollback_and_cancelled_cold_reader_leave_preparation_with_its_owner() -> None:
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Prepared"),))
        registry = Registry()
        registry.configure_metadata_cache(None)
        proof = RuntimeCacheProof(registry)
        await proof.prepare(h.database.engine)
        with (
            patch.object(registry, "start_warm", side_effect=AssertionError),
            patch.object(CalculationCatalogue, "__init__", side_effect=AssertionError),
        ):
            cold = asyncio.create_task(read(h, registry, proof))
            await asyncio.sleep(0.05)
            assert not cold.done()
            cold.cancel()
            with pytest.raises(asyncio.CancelledError):
                await cold
            assert registry.ready_stamp is None
        await registry.warm(h.database.engine)
        stamp = registry.ready_stamp
        applier = await h.container.get(SchemaApplier)
        async with h.database.engine.connect() as connection:
            transaction = await connection.begin()
            await applier.apply_definitions(
                connection, [parse_definition(document("Prepared", required=False))]
            )
            await transaction.rollback()
        with patch.object(CalculationCatalogue, "__init__", side_effect=AssertionError):
            await registry.warm(h.database.engine)
            assert registry.ready_stamp == stamp
            assert await read(h, registry, proof)

    run_identity_scenario(scenario)
