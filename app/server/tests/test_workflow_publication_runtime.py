"""Real PG/Redis publication, restoration and independently owned recovery."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.cache.key import CacheKey
from mp_crm.core.cache.publication import PublicationStore
from mp_crm.core.cache.shared import SharedCache
from mp_crm.core.config import Settings
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.definition import Definition
from mp_crm.core.workflows.event_settings import EventSettings
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.prepared import PreparedWorkflowCatalogue
from mp_crm.orm.workflows.prepared_codec import decode, encode
from mp_crm.orm.workflows.publication_runtime import (
    POINTER,
    WorkflowPublicationRuntime,
    payload_key,
)
from mp_crm.orm.workflows.repository import WorkflowRepository
from tests.execution_support import ExpectedRollbackError
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_subscription_selector_postgres import (
    published_definition,
    seed_published,
)

if TYPE_CHECKING:
    from collections.abc import Sequence

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


def test_saved_action_replaces_redis_descriptor_only_after_commit() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        backend = RedisCacheBackend(
            Settings.model_validate({"cache_redis_url": _redis_url()})
        )
        namespace = "action-" + uuid4().hex
        cache = SharedCache(backend, namespace, 1)
        store = PublicationStore(backend, namespace, 1)
        owner = WorkflowPublicationRuntime(harness.database.engine, cache, store)
        reader = WorkflowPublicationRuntime(harness.database.engine, cache, store)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        writer = WorkflowRepository(raw)
        action_id = uuid4()
        action = Action(key="start", label="Before", object_key="Item", scope="record")
        definition = published_definition("Item", "action")
        definition = definition.model_copy(
            update={
                "trigger": definition.trigger.model_copy(
                    update={
                        "config": {
                            "actionId": str(action_id),
                            "action": action.model_dump(mode="json"),
                        }
                    }
                )
            }
        )
        await seed_published(harness, [definition])
        await raw.execute(
            lambda: writer.save_action(action_id, 0, action.model_dump_json())
        )
        await owner.start()
        writer.configure_publication(owner)
        try:
            before = await reader.current()
            changed = action.model_copy(
                update={"label": "After", "scope": "object", "color": "#efb100"}
            )

            async def save(*, rollback: bool) -> None:
                await lock_calculations(raw.session)
                await writer.save_action(action_id, 1, changed.model_dump_json())
                if rollback:
                    raise ExpectedRollbackError

            with pytest.raises(ExpectedRollbackError):
                await raw.execute(lambda: save(rollback=True))
            assert (await reader.current()).ready_revision == before.ready_revision
            await raw.execute(lambda: save(rollback=False))
            await owner.refresh()
            with patch.object(
                Definition, "model_validate_json", side_effect=AssertionError("compile")
            ):
                after = await reader.current()
            assert after.ready_revision != before.ready_revision
            assert after.actions("Item", "record") == ()
            assert after.actions("Item", "object")[0]["label"] == "After"
            assert after.actions("Item", "object")[0]["color"] == "#efb100"
            assert (
                after.matching("Item", ("action",))[0].definition.graph
                == definition.graph
            )
        finally:
            await owner.close()
            await reader.close()
            await backend.close()

    run_identity_scenario(scenario)


def _redis_url() -> str:
    if not _REDIS_URL:
        pytest.skip("Set disposable Redis URL")
    return _REDIS_URL


def _check_codec(restored: PreparedWorkflowCatalogue, key: str) -> None:
    payload = encode(restored)
    with patch.object(
        Definition, "model_validate_json", side_effect=AssertionError("compile")
    ):
        assert decode(payload).matching(key, ("update",)) == restored.matching(
            key, ("update",)
        )
    malformed = json.loads(payload)
    malformed["versions"][0][2][2]["name"] = 123
    with pytest.raises(ValueError, match="Invalid prepared"):
        decode(json.dumps(malformed).encode())


def test_workflow_redis_publication_restoration_recovery_and_rollback() -> None:
    url = _redis_url()

    async def scenario(harness: IdentityHarness) -> None:
        namespace = "workflow-" + uuid4().hex
        backend = RedisCacheBackend(Settings.model_validate({"cache_redis_url": url}))
        cache, store = (
            SharedCache(backend, namespace, 1),
            PublicationStore(backend, namespace, 1),
        )
        owner = WorkflowPublicationRuntime(harness.database.engine, cache, store)
        reader = WorkflowPublicationRuntime(harness.database.engine, cache, store)
        key = f"Prepared{uuid4().hex}"
        definition = published_definition(key)
        await seed_published(harness, [definition])
        await owner.start()
        try:
            with (
                patch.object(
                    Definition,
                    "model_validate_json",
                    side_effect=AssertionError("compile"),
                ),
                patch.object(
                    EventSettings,
                    "model_validate",
                    side_effect=AssertionError("compile"),
                ),
            ):
                restored = await reader.current()
            selected = restored.matching(key, ("update",))
            _check_codec(restored, key)
            raw = await harness.container.get(SqlAlchemyUnitOfWork)
            writer = WorkflowRepository(raw)
            writer.configure_publication(owner)
            changed = definition.model_copy(update={"name": "Changed"})

            async def publish(*, rollback: bool) -> None:
                await lock_calculations(raw.session)
                await writer.publish(
                    selected[0].workflow_id,
                    2,
                    changed.model_dump_json(),
                    changed.checksum(),
                )
                if rollback:
                    raise ExpectedRollbackError

            with pytest.raises(ExpectedRollbackError):
                await raw.execute(lambda: publish(rollback=True))
            assert (await reader.current()).ready_revision == restored.ready_revision
            await raw.execute(lambda: publish(rollback=False))
            assert (await reader.current()).matching(key, ("update",))[
                0
            ].definition.name == "Changed"
            # A second publisher samples authoritative state, never replays its
            # old source after the first publisher has advanced it.
            await reader.refresh()
            assert (await owner.current()).matching(key, ("update",))[
                0
            ].definition.name == "Changed"
            await owner.close()
            pointer = await store.read(POINTER)
            assert pointer is not None
            await asyncio.sleep(0.8)
            assert await store.read(POINTER) is None
            await cache.invalidate(payload_key(pointer.decode()))
            waiting = asyncio.create_task(reader.current())
            await asyncio.sleep(0.05)
            assert not waiting.done()
            # Requests never start refresh: only explicit lifecycle recovery does.
            await reader.start()
            recovered = await waiting
            assert recovered.matching(key, ("update",))[0].definition.name == "Changed"
        finally:
            await owner.close()
            await reader.close()
            await backend.close()

    run_identity_scenario(scenario)


def test_slow_publisher_cannot_cross_new_publication_commit() -> None:
    url = _redis_url()

    async def scenario(harness: IdentityHarness) -> None:
        namespace = "workflow-race-" + uuid4().hex
        backend = RedisCacheBackend(Settings.model_validate({"cache_redis_url": url}))
        cache = SharedCache(backend, namespace, 1)
        store = PublicationStore(backend, namespace, 1)
        owner = WorkflowPublicationRuntime(harness.database.engine, cache, store)
        key = f"Prepared{uuid4().hex}"
        definition = published_definition(key)
        await seed_published(harness, [definition])
        await owner.refresh()
        selected = (await owner.current()).matching(key, ("update",))[0]
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        writer = WorkflowRepository(raw)
        writer.configure_publication(owner)
        changed = definition.model_copy(update={"name": "Newest"})
        reached, release, writer_started = (
            asyncio.Event(),
            asyncio.Event(),
            asyncio.Event(),
        )
        original = store.publish

        async def delayed(
            pointer: CacheKey,
            expected: bytes | None,
            value: bytes,
            dependencies: Sequence[CacheKey],
            *,
            ttl_ms: int,
        ) -> bool:
            reached.set()
            await release.wait()
            return await original(pointer, expected, value, dependencies, ttl_ms=ttl_ms)

        async def write() -> None:
            writer_started.set()
            await lock_calculations(raw.session)
            await writer.publish(
                selected.workflow_id, 2, changed.model_dump_json(), changed.checksum()
            )

        try:
            with patch.object(store, "publish", side_effect=delayed):
                publishing = asyncio.create_task(owner.refresh())
                await reached.wait()
                writing = asyncio.create_task(raw.execute(write))
                await writer_started.wait()
                await asyncio.sleep(0.05)
                assert not writing.done()
                release.set()
                await asyncio.gather(publishing, writing)
            assert (await owner.current()).matching(key, ("update",))[
                0
            ].definition.name == "Newest"
        finally:
            release.set()
            await owner.close()
            await backend.close()

    run_identity_scenario(scenario)


def test_semantic_scope_reader_ignores_old_redis_placement_snapshot() -> None:
    url = _redis_url()

    async def scenario(harness: IdentityHarness) -> None:
        namespace = "workflow-scope-upgrade-" + uuid4().hex
        backend = RedisCacheBackend(Settings.model_validate({"cache_redis_url": url}))
        cache, store = (
            SharedCache(backend, namespace, 1),
            PublicationStore(backend, namespace, 1),
        )
        owner = WorkflowPublicationRuntime(harness.database.engine, cache, store)
        reader = WorkflowPublicationRuntime(harness.database.engine, cache, store)
        key = f"Prepared{uuid4().hex}"
        definition = published_definition(key, "action")
        legacy_action = {
            "key": "approve",
            "label": "Approve",
            "object_key": key,
            "target": "record",
            "placements": [{"surface": "list", "position": 10}],
        }
        definition = definition.model_copy(
            update={
                "trigger": definition.trigger.model_copy(
                    update={"config": {"action": legacy_action}}
                )
            }
        )
        await seed_published(harness, [definition])
        prepared = PreparedWorkflowCatalogue()
        await prepared.warm(harness.database.engine)
        revision, published, _ = prepared.export()
        legacy = PreparedWorkflowCatalogue()
        legacy.restore(
            revision,
            published,
            {
                (key, "list"): (
                    {
                        **legacy_action,
                        "position": 10,
                        "workflowId": str(published[0].workflow_id),
                        "versionId": str(published[0].id),
                    },
                )
            },
        )
        payload = encode(legacy)
        pointer = f"{revision}:{hashlib.sha256(payload).hexdigest()}".encode()
        cached_key = payload_key(pointer.decode())
        old_pointer_key = CacheKey("workflow-ready", "catalogue", "v1")
        waiting: asyncio.Task[PreparedWorkflowCatalogue] | None = None
        try:
            assert await cache.put(cached_key, payload, ttl_seconds=5)
            assert await store.publish(
                old_pointer_key, None, pointer, (cached_key,), ttl_ms=500
            )
            waiting = asyncio.create_task(reader.current())
            await asyncio.sleep(0.05)
            assert not waiting.done()
            await owner.refresh()
            restored = await waiting
            assert restored.actions(key, "record")[0]["scope"] == "record"
            assert restored.actions(key, "compact") == restored.actions(key, "record")
            assert restored.actions(key, "list") == ()
            assert (
                restored.matching(key, ("action",))[0].definition.checksum()
                == definition.checksum()
            )
        finally:
            if waiting is not None and not waiting.done():
                waiting.cancel()
                await asyncio.gather(waiting, return_exceptions=True)
            await owner.close()
            await reader.close()
            await backend.close()

    run_identity_scenario(scenario)
