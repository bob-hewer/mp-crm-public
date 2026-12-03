"""Idle prepared owners renew only Redis leases from the shared observer."""

from __future__ import annotations

import os
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.cache.publication import PublicationStore
from mp_crm.core.cache.shared import SharedCache
from mp_crm.core.config import Settings
from mp_crm.orm.cache_revision_observer import CacheRevisionObserver
from mp_crm.orm.presentation.publication_runtime import POINTER as UI_POINTER
from mp_crm.orm.presentation.publication_runtime import PresentationPublicationRuntime
from mp_crm.orm.workflows.publication_runtime import POINTER as WORKFLOW_POINTER
from mp_crm.orm.workflows.publication_runtime import WorkflowPublicationRuntime
from mp_crm.orm.workflows.publication_runtime import payload_key as workflow_payload_key
from mp_crm.records.registry import Registry
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


@pytest.mark.parametrize("domain", ["workflow", "ui"])
def test_unchanged_producer_uses_zero_sql_and_missing_pointer_requires_fresh_fence(
    domain: str,
) -> None:
    url = _REDIS_URL
    if not url:
        pytest.skip("Set disposable Redis URL")

    async def scenario(harness: IdentityHarness) -> None:
        backend = RedisCacheBackend(Settings.model_validate({"cache_redis_url": url}))
        namespace = "revision-consumer-" + uuid4().hex
        cache, store = (
            SharedCache(backend, namespace, 1),
            PublicationStore(backend, namespace, 1),
        )
        observer = CacheRevisionObserver(harness.database.engine)
        registry = await harness.container.get(Registry)
        owner = (
            WorkflowPublicationRuntime(harness.database.engine, cache, store)
            if domain == "workflow"
            else PresentationPublicationRuntime(
                harness.database.engine, registry, cache, store
            )
        )
        pointer = WORKFLOW_POINTER if domain == "workflow" else UI_POINTER
        proof_method = "_source_revision" if domain == "workflow" else "_proof"
        await observer.start()
        owner.configure_revision_reader(observer.current)
        try:
            await owner.refresh()
            with patch.object(
                type(harness.database.engine),
                "begin",
                side_effect=AssertionError("idle SQL"),
            ):
                for _ in range(5):
                    await owner.refresh()
            assert await store.read(pointer) is not None
            await cache.invalidate(pointer)
            with patch.object(
                owner, proof_method, side_effect=AssertionError("unchanged source scan")
            ):
                # A missing Redis pointer cannot be recreated by cached-proof
                # CAS. Slow path reads only durable counters under CALC fence.
                await owner.refresh()
            assert await store.read(pointer) is not None
        finally:
            await owner.close()
            await observer.close()
            await backend.close()

    run_identity_scenario(scenario)


def test_workflow_renewal_preserves_lease_without_rewriting_bytes() -> None:
    url = _REDIS_URL
    if not url:
        pytest.skip("Set disposable Redis URL")

    async def scenario(harness: IdentityHarness) -> None:
        backend = RedisCacheBackend(Settings.model_validate({"cache_redis_url": url}))
        namespace = "workflow-renewal-" + uuid4().hex
        cache = SharedCache(backend, namespace, 1)
        store = PublicationStore(backend, namespace, 1)
        observer = CacheRevisionObserver(harness.database.engine)
        owner = WorkflowPublicationRuntime(harness.database.engine, cache, store)
        await observer.start()
        owner.configure_revision_reader(observer.current)
        try:
            with patch.object(cache, "put", wraps=cache.put) as writes:
                await owner.refresh()
                assert writes.call_count == 1
                with patch.object(
                    type(harness.database.engine),
                    "begin",
                    side_effect=AssertionError("idle source SQL"),
                ):
                    for _ in range(5):
                        await owner.refresh()
                assert writes.call_count == 1
                pointer = await store.read(WORKFLOW_POINTER)
                assert pointer is not None
                before_recovery = writes.call_count
                # The CAS checks dependencies on every short-lease renewal.
                # Removing bytes forces authoritative recovery immediately.
                await cache.invalidate(workflow_payload_key(pointer.decode()))
                await owner.refresh()
                assert writes.call_count == before_recovery + 1
                assert await store.read(WORKFLOW_POINTER) == pointer
                assert (
                    await cache.get(workflow_payload_key(pointer.decode())) is not None
                )
        finally:
            await owner.close()
            await observer.close()
            await backend.close()

    run_identity_scenario(scenario)
