"""Prepared preferences read Redis only; producer changes remain transactional."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncEngine

from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.execution.profiling import request_profile
from mp_crm.orm.execution.cache_revisions import read_revisions
from mp_crm.orm.presentation.prepared_preferences import (
    PREFERENCES_READY,
    PreparedPreferences,
    preference_pointer,
)
from mp_crm.orm.presentation.tables import preferences
from mp_crm.presentation.preference_service import UserPreferences
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from tests.prepared_cache_support import capture_request_sql
from tests.test_analytics_widgets import dashboard
from tests.test_identity_postgres import run_identity_scenario
from tests.test_metadata_publication_postgres import setup

if TYPE_CHECKING:
    from collections.abc import Sequence
    from uuid import UUID

    from mp_crm.core.cache.key import CacheKey
    from mp_crm.core.cache.publication import PublicationStore
    from mp_crm.core.cache.shared import SharedCache
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("calendar_mode", ["default", "custom"])
def test_dashboard_and_calendar_survive_real_publication_to_a_fresh_sql_free_reader(
    calendar_mode: str,
) -> None:
    async def scenario(h: IdentityHarness) -> None:
        admin = await h.bootstrap()
        backend, cache, store, _ = setup(h)
        registry = Registry()
        registry.configure_metadata_cache(cache)
        await registry.warm(h.database.engine)
        producer = PreparedPreferences(registry, h.database.engine, cache, store)
        reader_engine = MagicMock(spec_set=AsyncEngine)
        reader_engine.connect.side_effect = AssertionError(
            "Reader opened a SQL connection"
        )
        reader_engine.begin.side_effect = AssertionError(
            "Reader opened a SQL transaction"
        )
        consumer = PreparedPreferences(registry, reader_engine, cache, store)
        try:
            await producer.start()
            service = await h.container.get(UserPreferences)
            values: dict[str, object] = {"theme": "dark", "dashboard": dashboard()}
            if calendar_mode == "custom":
                values["calendar"] = {
                    "objects": [],
                    "defaultView": "month",
                    "startHour": 9,
                    "endHour": 22,
                    "colorByObject": False,
                }
            saved = await service.replace(admin.id, 0, values)
            async with h.database.engine.connect() as connection:
                before = (
                    await connection.execute(
                        select(preferences.c.values_json).where(
                            preferences.c.user_id == admin.id
                        )
                    )
                ).scalar_one()
            await producer.changed(admin.id)
            await producer.refresh()
            # A distinct consumer must restore the actual Redis publication.
            # SQL or a producer's in-process normalized state cannot mask failure.
            with capture_request_sql(), request_profile() as profile:
                restored = await consumer.get(admin.id)
                assert not profile.sql
            assert restored == saved
            assert restored.prepared
            assert restored.values["dashboard"] == values["dashboard"]
            assert restored.values["calendar"] == saved.values["calendar"]
            async with h.database.engine.connect() as connection:
                after = (
                    await connection.execute(
                        select(preferences.c.values_json).where(
                            preferences.c.user_id == admin.id
                        )
                    )
                ).scalar_one()
            assert before == after
        finally:
            await consumer.close()
            await producer.close()
            await registry.close()
            await backend.close()

    run_identity_scenario(scenario)


async def publish_with_expired_readiness(
    owner: PreparedPreferences,
    cache: SharedCache,
    store: PublicationStore,
    user_id: UUID,
    version: int,
) -> None:
    await cache.invalidate(PREFERENCES_READY)
    await owner.changed(user_id)
    pointer = await store.read(preference_pointer(user_id))
    assert pointer is not None
    assert json.loads(pointer)[:3] == [1, str(user_id), version]
    assert await store.read(PREFERENCES_READY) is None
    # This standalone producer has no periodic owner. Advance it after checking
    # that changed() published the user's revision independently of readiness.
    await owner.refresh()


def test_defaults_changes_rollback_and_zero_sql_observer_renewal() -> None:
    async def scenario(h: IdentityHarness) -> None:
        admin = await h.bootstrap()
        backend, cache, store, _ = setup(h)
        registry = Registry()
        registry.configure_metadata_cache(cache)
        await registry.warm(h.database.engine)
        owner = PreparedPreferences(registry, h.database.engine, cache, store)
        try:
            await owner.refresh()
            async with h.database.engine.connect() as connection:
                revisions = await read_revisions(connection)
            owner.configure_revision_reader(AsyncMock(return_value=revisions))
            with (
                patch.object(
                    type(h.database.engine), "connect", side_effect=AssertionError
                ),
                patch.object(
                    type(h.database.engine), "begin", side_effect=AssertionError
                ),
            ):
                for _ in range(3):
                    assert (await owner.get(admin.id)).version == 0
                    await owner.refresh()
                with patch.object(owner, "_renew_after", 0):
                    await owner.refresh()
            service = await h.container.get(UserPreferences)
            saved = await service.replace(admin.id, 0, {"theme": "dark"})
            await publish_with_expired_readiness(
                owner, cache, store, admin.id, saved.version
            )
            assert await owner.get(admin.id) == saved
            async with h.database.engine.connect() as connection:
                transaction = await connection.begin()
                await connection.execute(
                    update(preferences)
                    .where(preferences.c.user_id == admin.id)
                    .values(version=2)
                )
                await transaction.rollback()
            await owner.refresh()
            assert await owner.get(admin.id) == saved
            assert owner.retained_payload_bytes == 0
            assert await cache.invalidate(preference_pointer(admin.id))
            await cache.invalidate(PREFERENCES_READY)
            await owner.refresh()
            assert await owner.get(admin.id) == saved
            await cache.invalidate(PREFERENCES_READY)
            with pytest.raises(ConfigurationUnavailableError):
                await owner.get(admin.id)
            await owner.refresh()
            async with h.database.engine.begin() as connection:
                await connection.execute(
                    update(identity_table)
                    .where(identity_table.c.id == admin.id)
                    .values(deleted_at=datetime.now(UTC))
                )
            await owner.changed(admin.id)
            with pytest.raises(ConfigurationUnavailableError):
                await owner.get(admin.id)
        finally:
            await owner.close()
            await registry.close()
            await backend.close()

    run_identity_scenario(scenario)


def test_long_initial_sweep_keeps_first_of_130_users_available() -> None:
    async def scenario(h: IdentityHarness) -> None:
        admin = await h.bootstrap()
        backend, cache, store, _ = setup(h)
        registry = Registry()
        registry.configure_metadata_cache(cache)
        await registry.warm(h.database.engine)
        actor_ids = [admin.id] + [uuid4() for _ in range(129)]
        async with h.database.engine.begin() as connection:
            user = record_table(await registry.get(connection, "User"))
            original_identity = dict(
                (
                    await connection.execute(
                        select(identity_table).where(identity_table.c.id == admin.id)
                    )
                )
                .mappings()
                .one()
            )
            original_user = dict(
                (
                    await connection.execute(
                        select(user).where(user.c.record_id == admin.id)
                    )
                )
                .mappings()
                .one()
            )
            await connection.execute(
                identity_table.insert(),
                [{**original_identity, "id": actor} for actor in actor_ids[1:]],
            )
            await connection.execute(
                user.insert(),
                [
                    {
                        **original_user,
                        "record_id": actor,
                        "email": f"{actor}@test.example",
                    }
                    for actor in actor_ids[1:]
                ],
            )
        owner = PreparedPreferences(registry, h.database.engine, cache, store)
        original_publish = store.publish

        async def delayed_publish(
            pointer: CacheKey,
            expected: bytes | None,
            value: bytes,
            dependencies: Sequence[CacheKey],
            *,
            ttl_ms: int,
        ) -> bool:
            await asyncio.sleep(0.6)
            return await original_publish(
                pointer, expected, value, dependencies, ttl_ms=ttl_ms
            )

        try:
            with patch.object(store, "publish", side_effect=delayed_publish):
                await owner.refresh()
            async with h.database.engine.connect() as connection:
                revisions = await read_revisions(connection)
            owner.configure_revision_reader(AsyncMock(return_value=revisions))
            for actor in (min(actor_ids), max(actor_ids)):
                assert (await owner.get(actor)).version == 0
            with (
                patch.object(
                    type(h.database.engine), "connect", side_effect=AssertionError
                ),
                patch.object(
                    type(h.database.engine), "begin", side_effect=AssertionError
                ),
            ):
                await owner.refresh()
                assert (await owner.get(min(actor_ids))).version == 0
        finally:
            await owner.close()
            await registry.close()
            await backend.close()

    run_identity_scenario(scenario)
