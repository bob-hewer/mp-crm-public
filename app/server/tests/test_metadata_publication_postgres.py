"""Producer fences plus real Redis provide SQL-free prepared metadata reads."""

from __future__ import annotations

import asyncio
import os
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.records.definitions import parse_definition
from mp_crm.records.metadata_publication import (
    METADATA_POINTER,
    MetadataPublication,
    MetadataPublicationOptions,
    decode_metadata_pointer,
)
from mp_crm.records.operation_scope import record_operation
from mp_crm.records.prepared_codec import prepared_key
from mp_crm.records.publication_context import (
    MetadataPublicationChangedError,
    metadata_publication_scope,
)
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.system_catalogue import SystemCatalogue
from tests.prepared_cache_support import redis_publication
from tests.test_identity_postgres import run_identity_scenario
from tests.test_registry_publication_stamp_postgres import document, publish

if TYPE_CHECKING:
    from mp_crm.cache.redis_backend import RedisCacheBackend
    from mp_crm.core.cache.publication import PublicationStore
    from mp_crm.core.cache.shared import SharedCache
    from mp_crm.records.models import AppliedPublicationStamp
    from tests.test_identity_postgres import IdentityHarness

_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")
pytestmark = pytest.mark.integration


def setup(
    h: IdentityHarness,
) -> tuple[RedisCacheBackend, SharedCache, PublicationStore, str]:
    if _REDIS_URL is None:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")
    deployment = "metadata-runtime-" + uuid4().hex
    backend, cache, store = redis_publication(
        _REDIS_URL, deployment, settings=h.settings
    )
    return backend, cache, store, deployment


async def disconnected_read(registry: Registry) -> bool:
    # No engine/bind: even connecting to PostgreSQL would fail this acceptance.
    async with AsyncSession() as session:
        with (
            patch.object(session, "connection", side_effect=AssertionError),
            patch.object(session, "execute", side_effect=AssertionError),
            patch.object(CalculationCatalogue, "__init__", side_effect=AssertionError),
        ):
            value = await registry.get(session, "Published")
            assert await registry.relations(session)
            assert await registry.table(session, value) is not None
            return value.field("name").required


def test_sql_free_cross_process_read_changes_scope_rollback_and_stale_producer() -> (
    None
):
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Published"),))
        backend, cache, store, deployment = setup(h)
        producer, consumer = Registry(), Registry()
        owner = MetadataPublication(producer, h.database.engine, cache, store)
        reader = MetadataPublication(consumer, h.database.engine, cache, store)
        stamps: list[AppliedPublicationStamp] = []
        try:
            await owner.refresh()
            first = decode_metadata_pointer(await store.read(METADATA_POINTER))
            assert first is not None
            stamps.append(first)
            assert await disconnected_read(consumer)
            await publish(h, (document("Published", required=False),))
            await owner.refresh()
            second = decode_metadata_pointer(await store.read(METADATA_POINTER))
            assert second is not None
            assert second != first
            stamps.append(second)
            assert not await disconnected_read(consumer)
            with metadata_publication_scope(first), record_operation(frozenset()):
                assert await disconnected_read(consumer)
            with (
                metadata_publication_scope(first),
                pytest.raises(MetadataPublicationChangedError),
            ):
                await disconnected_read(consumer)
            assert not await disconnected_read(consumer)
            applier = await h.container.get(SchemaApplier)
            async with h.database.engine.connect() as connection:
                transaction = await connection.begin()
                await applier.apply_definitions(
                    connection, [parse_definition(document("Published"))]
                )
                await transaction.rollback()
            with patch.object(
                CalculationCatalogue, "__init__", side_effect=AssertionError
            ):
                await owner.refresh()
            assert decode_metadata_pointer(await store.read(METADATA_POINTER)) == second
            # Freeze a producer at the preceding generation while current source
            # and the independently published pointer have already advanced.
            await publish(h, (document("Published"),))
            await reader.refresh()
            third = decode_metadata_pointer(await store.read(METADATA_POINTER))
            assert third is not None
            stamps.append(third)
            with (
                patch.object(producer, "warm", AsyncMock()),
                pytest.raises(ConfigurationUnavailableError),
            ):
                await owner.refresh()
            assert decode_metadata_pointer(await store.read(METADATA_POINTER)) == third
        finally:
            await owner.close()
            await reader.close()
            await backend.invalidate(METADATA_POINTER.storage_key(deployment))
            for stamp in stamps:
                await cache.invalidate(prepared_key(stamp))
            await backend.close()

    run_identity_scenario(scenario)


def test_configured_schema_own_transaction_rollback_and_failed_withdrawal() -> None:
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Published"),))
        backend, cache, store, deployment = setup(h)
        registry = Registry()
        owner = MetadataPublication(registry, h.database.engine, cache, store)
        applier = SchemaApplier(
            h.database.engine,
            registry,
            await h.container.get(SystemCatalogue),
            publication_cache=cache,
        )
        try:
            await owner.start()
            stamp = registry.ready_stamp
            assert stamp is not None
            async with AsyncSession(h.database.engine) as session:
                transaction = await session.begin()
                await lock_calculations(session)
                assert (await registry.get(session, "Published")).field("name").required
                connection = await session.connection()
                await applier.apply_definitions(
                    connection,
                    [parse_definition(document("Published", required=False))],
                )
                assert await store.read(METADATA_POINTER) is None
                # AsyncConnection mutation must invalidate its owning Session's
                # publication shortcut before exporting uncommitted definitions.
                assert (
                    not (await registry.get(session, "Published"))
                    .field("name")
                    .required
                )
                await transaction.rollback()
            await owner.refresh()
            assert await disconnected_read(registry)
            assert registry.ready_stamp == stamp
            with (
                patch.object(cache, "invalidate", AsyncMock(return_value=False)),
                pytest.raises(ConfigurationUnavailableError),
            ):
                async with h.database.engine.begin() as connection:
                    await applier.apply_definitions(
                        connection,
                        [parse_definition(document("Published", required=False))],
                    )
            assert await disconnected_read(registry)
            async with h.database.engine.connect() as connection:
                assert (
                    (await registry.get(connection, "Published")).field("name").required
                )
        finally:
            cleanup_stamp = registry.ready_stamp
            await owner.close()
            await backend.invalidate(METADATA_POINTER.storage_key(deployment))
            if cleanup_stamp is not None:
                await cache.invalidate(prepared_key(cleanup_stamp))
            await backend.close()

    run_identity_scenario(scenario)


def test_old_auth_context_crossing_schema_commit_restarts_after_record_fence() -> None:
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Published"),))
        backend, cache, store, deployment = setup(h)
        registry = Registry()
        owner = MetadataPublication(registry, h.database.engine, cache, store)
        applier = SchemaApplier(
            h.database.engine,
            registry,
            await h.container.get(SystemCatalogue),
            publication_cache=cache,
        )
        stamps: list[AppliedPublicationStamp] = []
        try:
            await owner.start()
            old = registry.ready_stamp
            assert old is not None
            stamps.append(old)

            async def old_request() -> None:
                with (
                    metadata_publication_scope(old),
                    record_operation(frozenset({"Published"})),
                ):
                    async with AsyncSession(h.database.engine) as session:
                        await lock_calculations(session, shared=True)
                        await registry.get(session, "Published")

            async with h.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection,
                    [parse_definition(document("Published", required=False))],
                )
                assert await store.read(METADATA_POINTER) is None
                pending = asyncio.create_task(old_request())
                await asyncio.sleep(0.05)
                assert not pending.done()
            await owner.refresh()
            with pytest.raises(MetadataPublicationChangedError):
                await pending
            current = registry.ready_stamp
            assert current is not None
            stamps.append(current)
            assert not await disconnected_read(registry)
        finally:
            await owner.close()
            await backend.invalidate(METADATA_POINTER.storage_key(deployment))
            for stamp in stamps:
                await cache.invalidate(prepared_key(stamp))
            await backend.close()

    run_identity_scenario(scenario)


def test_loss_fails_closed_reader_never_starts_warm_and_background_recovers() -> None:
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Published"),))
        backend, cache, store, deployment = setup(h)
        producer, consumer = Registry(), Registry()
        owner = MetadataPublication(producer, h.database.engine, cache, store)
        reader = MetadataPublication(
            consumer,
            h.database.engine,
            cache,
            store,
            options=MetadataPublicationOptions(wait_seconds=0.08),
        )
        try:
            await owner.refresh()
            stamp = producer.ready_stamp
            assert stamp is not None
            assert await disconnected_read(consumer)
            await backend.invalidate(METADATA_POINTER.storage_key(deployment))
            with (
                patch.object(consumer, "start_warm", side_effect=AssertionError),
                pytest.raises(ConfigurationUnavailableError),
            ):
                await disconnected_read(consumer)
            assert await store.read(METADATA_POINTER) is None
            await owner.start()
            await backend.invalidate(METADATA_POINTER.storage_key(deployment))
            # Recovery belongs to the already running worker, not a read.
            async with asyncio.timeout(5):
                while True:
                    if (
                        await backend.get(METADATA_POINTER.storage_key(deployment))
                        is not None
                    ):
                        break
                    await asyncio.sleep(0.025)
            assert await disconnected_read(consumer)
            assert decode_metadata_pointer(await store.read(METADATA_POINTER)) == stamp
        finally:
            cleanup_stamp = producer.ready_stamp
            await owner.close()
            await reader.close()
            await backend.invalidate(METADATA_POINTER.storage_key(deployment))
            if cleanup_stamp is not None:
                await cache.invalidate(prepared_key(cleanup_stamp))
            await backend.close()

    run_identity_scenario(scenario)


def test_observer_unchanged_renewal_has_no_sql_and_missing_pointer_is_fenced() -> None:
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Published"),))
        backend, cache, store, _ = setup(h)
        registry = Registry()
        owner = MetadataPublication(registry, h.database.engine, cache, store)
        revision = AsyncMock(return_value={"metadata": 1})
        owner.configure_revision_reader(revision)
        try:
            await owner.refresh()
            with patch.object(registry, "warm", side_effect=AssertionError):
                await owner.refresh()
            assert await cache.invalidate(METADATA_POINTER)
            with (
                patch.object(registry, "warm", side_effect=RuntimeError("fenced")),
                pytest.raises(RuntimeError, match="fenced"),
            ):
                await owner.refresh()
            assert await store.read(METADATA_POINTER) is None
        finally:
            await owner.close()
            await backend.close()

    run_identity_scenario(scenario)
