"""A writer must not wait for its metadata publisher while retaining its fence."""

from __future__ import annotations

import asyncio
import os
from dataclasses import replace
from http import HTTPStatus
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.config import Settings
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.auth.login_throttle import LoginThrottle
from mp_crm.orm.execution import unit_of_work
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.metadata_publication import METADATA_POINTER, MetadataPublication
from mp_crm.records.publication_context import (
    MetadataPublicationChangedError,
    metadata_publication_scope,
)
from mp_crm.records.registry import Registry
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_prepared_auth_lifecycle_postgres import prepared_client
from tests.test_registry_publication_stamp_postgres import document, publish

if TYPE_CHECKING:
    from datetime import datetime

    from dishka import AsyncContainer
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

    from mp_crm.records.models import AppliedPublicationStamp
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


@pytest.mark.parametrize("loss", ["missing", "expired"])
def test_login_waits_for_metadata_before_taking_its_exclusive_fence(loss: str) -> None:
    if _REDIS_URL is None:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")

    async def scenario(h: IdentityHarness) -> None:
        namespace = "prepared-prologue-" + uuid4().hex
        backend = RedisCacheBackend(
            Settings.model_validate({"cache_redis_url": _REDIS_URL})
        )
        publisher_entered, publish = asyncio.Event(), asyncio.Event()
        exclusive_entered = asyncio.Event()
        # The gate pauses the real producer immediately before its source fence.
        activate = MetadataPublication._activate  # pyright: ignore[reportPrivateUsage]  # noqa: SLF001
        acquire = unit_of_work.lock_calculations

        async def paused_publish(
            owner: MetadataPublication, stamp: AppliedPublicationStamp
        ) -> bool:
            publisher_entered.set()
            await publish.wait()
            return await activate(owner, stamp)

        async def observed_acquire(
            executor: AsyncConnection | AsyncSession, *, shared: bool = False
        ) -> None:
            await acquire(executor, shared=shared)
            if not shared:
                exclusive_entered.set()

        try:
            async with prepared_client(h, namespace=namespace) as client:
                pointer = METADATA_POINTER.storage_key(namespace)
                with (
                    patch.object(MetadataPublication, "_activate", paused_publish),
                    patch.object(unit_of_work, "lock_calculations", observed_acquire),
                ):
                    if loss == "missing":
                        await backend.invalidate(pointer)
                    else:
                        value = await backend.get(pointer)
                        assert value is not None
                        await backend.put(pointer, value, 1)
                        await asyncio.sleep(0.01)
                    await asyncio.wait_for(publisher_entered.wait(), timeout=2)
                    request = asyncio.create_task(
                        client.post(
                            "/api/auth/login",
                            json={
                                "email": "admin@example.com",
                                "password": password_value(),
                            },
                        )
                    )
                    try:
                        await asyncio.sleep(0.075)
                        assert not exclusive_entered.is_set()
                        publish.set()
                        response = await asyncio.wait_for(request, timeout=3)
                        assert response.status_code == HTTPStatus.OK, response.text
                    finally:
                        publish.set()
                        request.cancel()
                        await asyncio.gather(request, return_exceptions=True)
        finally:
            publish.set()
            await backend.close()

    run_identity_scenario(scenario, timeout=30)


def test_ambient_old_snapshot_is_rebound_to_the_current_fenced_generation() -> None:
    async def scenario(h: IdentityHarness) -> None:
        await h.bootstrap()
        await publish(h, (document("Rebound"),))
        containers: list[AsyncContainer] = []
        async with prepared_client(h, containers=containers):
            registry = await containers[0].get(Registry)
            raw = await containers[0].get(SqlAlchemyUnitOfWork)
            uow = await containers[0].get(IUnitOfWork)

            async def outer() -> None:
                first = await registry.get(raw.session, "Rebound")
                assert first.field("name").required
                before = await registry.operation_publication(wait=False)
                published = asyncio.Event()
                activate = MetadataPublication._activate  # pyright: ignore[reportPrivateUsage]  # noqa: SLF001

                async def observe_publication(
                    owner: MetadataPublication, stamp: AppliedPublicationStamp
                ) -> bool:
                    ready = await activate(owner, stamp)
                    if ready and stamp != before:
                        published.set()
                    return ready

                with patch.object(
                    MetadataPublication, "_activate", observe_publication
                ):
                    await publish(h, (document("Rebound", required=False),))
                    await asyncio.wait_for(published.wait(), timeout=3)

                async def command() -> bool:
                    current = await registry.get(raw.session, "Rebound")
                    return current.field("name").required

                # Same ambient session, but the inner operation now fences the
                # newer source; its preceding unfenced snapshot must not survive.
                assert not await uow.execute(command)

            await raw.execute(outer)

    run_identity_scenario(scenario, timeout=30)


def test_nested_required_metadata_cannot_override_a_fenced_operation_pin() -> None:
    async def scenario(h: IdentityHarness) -> None:
        verified: list[AppliedPublicationStamp] = []
        verify = Registry.verify_operation_publication
        reserve = LoginThrottle.reserve
        callbacks = 0
        rejected = False

        async def remember_stamp(
            registry: Registry, stamp: AppliedPublicationStamp | None
        ) -> None:
            await verify(registry, stamp)
            assert stamp is not None
            verified.append(stamp)

        async def conflicting_scope(
            owner: LoginThrottle, account: bytes, address: bytes, now: datetime
        ) -> int:
            nonlocal callbacks, rejected
            callbacks += 1
            stamp = verified[0]
            with metadata_publication_scope(
                replace(stamp, generation=stamp.generation + 1)
            ):
                try:
                    return await reserve(owner, account, address, now)
                except MetadataPublicationChangedError:
                    rejected = True
                    raise

        async with prepared_client(h) as client:
            with (
                patch.object(Registry, "verify_operation_publication", remember_stamp),
                patch.object(LoginThrottle, "reserve", conflicting_scope),
            ):
                response = await client.post(
                    "/api/auth/login",
                    json={
                        "email": "admin@example.com",
                        "password": password_value(),
                    },
                )
                assert response.status_code == HTTPStatus.SERVICE_UNAVAILABLE
                assert callbacks == 1
                assert rejected

    run_identity_scenario(scenario, timeout=30)


@pytest.mark.parametrize("loss", ["before_verify", "after_verify"])
def test_pointer_loss_at_fence_retries_only_the_prologue(loss: str) -> None:
    if _REDIS_URL is None:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")

    async def scenario(h: IdentityHarness) -> None:
        namespace = "prepared-recheck-" + uuid4().hex
        backend = RedisCacheBackend(
            Settings.model_validate({"cache_redis_url": _REDIS_URL})
        )
        publish = asyncio.Event()
        # Pause actual recovery until the selected transaction boundary is reached.
        activate = MetadataPublication._activate  # pyright: ignore[reportPrivateUsage]  # noqa: SLF001
        verify = Registry.verify_operation_publication
        reserve = LoginThrottle.reserve
        first = True
        callbacks = 0

        async def paused_publish(
            owner: MetadataPublication, stamp: AppliedPublicationStamp
        ) -> bool:
            await publish.wait()
            return await activate(owner, stamp)

        async def lose_pointer(
            registry: Registry, stamp: AppliedPublicationStamp | None
        ) -> None:
            nonlocal first
            if not first:
                await verify(registry, stamp)
                return
            first = False
            assert callbacks == 0
            pointer = METADATA_POINTER.storage_key(namespace)
            if loss == "before_verify":
                await backend.invalidate(pointer)
                try:
                    await verify(registry, stamp)
                finally:
                    publish.set()
            else:
                await verify(registry, stamp)
                await backend.invalidate(pointer)

        async def observe_reserve(
            owner: LoginThrottle, account: bytes, address: bytes, now: datetime
        ) -> int:
            nonlocal callbacks
            callbacks += 1
            result = await reserve(owner, account, address, now)
            # With post-verify loss this requires lazy metadata consumption to
            # complete from the exact pinned native generation, without waiting.
            publish.set()
            return result

        try:
            async with prepared_client(h, namespace=namespace) as client:
                with (
                    patch.object(MetadataPublication, "_activate", paused_publish),
                    patch.object(
                        Registry, "verify_operation_publication", lose_pointer
                    ),
                    patch.object(LoginThrottle, "reserve", observe_reserve),
                ):
                    response = await asyncio.wait_for(
                        client.post(
                            "/api/auth/login",
                            json={
                                "email": "admin@example.com",
                                "password": password_value(),
                            },
                        ),
                        timeout=3,
                    )
                    assert response.status_code == HTTPStatus.OK, response.text
                    assert callbacks == 1
        finally:
            publish.set()
            await backend.close()

    run_identity_scenario(scenario, timeout=30)
