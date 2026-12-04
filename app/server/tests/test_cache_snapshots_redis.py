"""Real Redis harness for inactive plan/metadata candidates, with exact cleanup."""

import asyncio
import os
from dataclasses import replace
from uuid import uuid4

import pytest

from mp_crm.bootstrap.container import create_container
from mp_crm.core.access.access_plan import compile_access_plan
from mp_crm.core.access.effective_acl import merge_effective_acl
from mp_crm.core.access.models import Permission, PolicyState
from mp_crm.core.cache import SharedCache
from mp_crm.core.cache.access_plan_snapshot import (
    AccessPlanCacheContext,
    access_plan_snapshot_key,
    decode_access_plan_snapshot,
    encode_access_plan_snapshot,
)
from mp_crm.core.cache.applied_domain import applied_domain
from mp_crm.core.cache.key import CacheKey
from mp_crm.core.cache.metadata_snapshot import (
    decode_metadata_snapshot,
    encode_metadata_snapshot,
    metadata_snapshot_key,
)
from mp_crm.core.config import Settings
from mp_crm.records.definitions import parse_definition
from mp_crm.records.models import AppliedPublicationStamp

_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


async def wait_for_expiry(cache: SharedCache, key: CacheKey) -> None:
    # Redis owns expiry and can run on a different clock from pytest.
    async with asyncio.timeout(1):
        while True:
            if await cache.get(key) is None:
                return
            await asyncio.sleep(0.02)


def test_real_redis_candidate_wire_revision_expiry_and_corruption() -> None:
    url = _REDIS_URL
    if not url:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to the disposable Redis service")

    async def scenario() -> None:
        definition = parse_definition(
            {
                "formatVersion": 2,
                "key": "CacheExample",
                "titleField": "name",
                "fields": {"name": {"type": "short_text", "required": True}},
            }
        )
        domain = applied_domain((definition,))
        old_stamp = AppliedPublicationStamp(
            1, domain.source_revision, domain.identity_revision
        )
        current_stamp = replace(old_stamp, generation=2)
        permission = Permission(definition.key, "read", "all")
        context = AccessPlanCacheContext(
            uuid4(),
            PolicyState(42, (permission,), ((permission,),)),
            domain,
            administrator=False,
        )
        current = replace(context, policy=replace(context.policy, revision=43))

        def payload(candidate: AccessPlanCacheContext) -> bytes:
            plan = compile_access_plan(
                merge_effective_acl(candidate.policy, domain.definitions),
                domain.definitions,
                actor_id=candidate.actor_id,
            )
            return encode_access_plan_snapshot(plan, candidate)

        old_key, current_key = (
            access_plan_snapshot_key(context),
            access_plan_snapshot_key(current),
        )
        reference = replace(current, mode="reference", reference_object="User")
        reference_key = access_plan_snapshot_key(reference)
        metadata_old, metadata_current, expiring = (
            metadata_snapshot_key("applied", old_stamp),
            metadata_snapshot_key("applied", current_stamp),
            metadata_snapshot_key("expiring", current_stamp),
        )
        keys = (
            old_key,
            current_key,
            reference_key,
            metadata_old,
            metadata_current,
            expiring,
        )
        settings = Settings.model_validate(
            {
                "cache_redis_url": url,
                "cache_namespace": f"candidate_{uuid4().hex}",
                "cache_timeout_seconds": 1,
            }
        )
        first, second = create_container(settings), create_container(settings)
        writer: SharedCache | None = None
        try:
            writer, reader = await first.get(SharedCache), await second.get(SharedCache)
            assert await writer.put(current_key, payload(current), ttl_seconds=2)
            # An older producer finishing later cannot change the current key.
            assert await writer.put(old_key, payload(context), ttl_seconds=2)
            assert (
                decode_access_plan_snapshot(await reader.get(current_key), current)
                is not None
            )
            assert (
                decode_access_plan_snapshot(await reader.get(old_key), current) is None
            )
            # Even accidentally misplaced valid bytes do not cross security mode.
            assert await writer.put(reference_key, payload(current), ttl_seconds=2)
            assert (
                decode_access_plan_snapshot(await reader.get(reference_key), reference)
                is None
            )
            assert await writer.put(
                metadata_current,
                encode_metadata_snapshot("applied", current_stamp, domain),
                ttl_seconds=2,
            )
            assert await writer.put(
                metadata_old,
                encode_metadata_snapshot("applied", old_stamp, domain),
                ttl_seconds=2,
            )
            assert (
                decode_metadata_snapshot(
                    await reader.get(metadata_current), "applied", current_stamp
                )
                is not None
            )
            assert (
                decode_metadata_snapshot(
                    await reader.get(metadata_old), "applied", current_stamp
                )
                is None
            )
            assert await writer.put(current_key, b"corrupt-cache-copy", ttl_seconds=2)
            assert (
                decode_access_plan_snapshot(await reader.get(current_key), current)
                is None
            )
            assert await writer.put(
                metadata_current, b"corrupt-cache-copy", ttl_seconds=2
            )
            assert (
                decode_metadata_snapshot(
                    await reader.get(metadata_current), "applied", current_stamp
                )
                is None
            )
            assert await writer.put(
                expiring,
                encode_metadata_snapshot("expiring", current_stamp, domain),
                ttl_seconds=0.1,
            )
            assert (
                decode_metadata_snapshot(
                    await reader.get(expiring), "expiring", current_stamp
                )
                is not None
            )
            await wait_for_expiry(reader, expiring)
            assert reader.metrics().errors == 0
        finally:
            if writer is not None:
                for key in keys:
                    assert await writer.invalidate(key)
                    assert await writer.get(key) is None
            await second.close()
            await first.close()

    asyncio.run(scenario())
