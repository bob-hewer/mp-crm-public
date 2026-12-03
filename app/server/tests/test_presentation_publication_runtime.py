"""Prepared shared UI preserves projection and observes layout-only changes."""

from __future__ import annotations

import json
import os
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import update

from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.cache.publication import PublicationStore
from mp_crm.core.cache.shared import SharedCache
from mp_crm.core.config import Settings
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.orm.calculations.locking import lock_calculations, set_operation_mode
from mp_crm.orm.configuration.repository import ConfigurationRepository
from mp_crm.orm.configuration.tables import resources
from mp_crm.orm.presentation.layout_repository import LayoutRepository
from mp_crm.orm.presentation.publication_runtime import PresentationPublicationRuntime
from mp_crm.orm.presentation.tables import layouts
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.presentation.i_layout_repository import ILayoutRepository
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.presentation.layouts import KINDS
from mp_crm.records.registry import Registry
from tests.execution_support import ExpectedRollbackError
from tests.presentation_support import ENTITY, apply, layout
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


def test_shared_ui_prepared_projection_and_layout_only_publication() -> None:
    url = _REDIS_URL
    if not url:
        pytest.skip("Set disposable Redis URL")

    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness, layouts=(layout(),))
        queries = await harness.container.get(LayoutQueries)
        expected = {kind: await queries.get(admin.id, ENTITY, kind) for kind in KINDS}
        registry = await harness.container.get(Registry)
        backend = RedisCacheBackend(Settings.model_validate({"cache_redis_url": url}))
        namespace = "prepared-ui-" + uuid4().hex
        cache, store = (
            SharedCache(backend, namespace, 1),
            PublicationStore(backend, namespace, 1),
        )
        owner = PresentationPublicationRuntime(
            harness.database.engine, registry, cache, store
        )
        reader = PresentationPublicationRuntime(
            harness.database.engine, registry, cache, store
        )
        await owner.start()
        repository = await harness.container.get(ILayoutRepository)
        assert isinstance(repository, LayoutRepository)
        repository.configure_publication(reader)
        try:
            with (
                patch(
                    "mp_crm.presentation.layout_queries.parse_layout",
                    side_effect=AssertionError("compile"),
                ),
                patch(
                    "mp_crm.presentation.layout_queries.default_layout",
                    side_effect=AssertionError("default compile"),
                ),
                patch(
                    "mp_crm.presentation.layout_queries.migrate_record_layout",
                    side_effect=AssertionError("migration"),
                ),
            ):
                actual = {
                    kind: await queries.get(admin.id, ENTITY, kind) for kind in KINDS
                }
                assert actual == expected
            before = await reader.current()
            await _resource_reads(harness, reader)
            async with harness.database.engine.begin() as connection:
                await lock_calculations(connection)
                await connection.execute(
                    update(layouts)
                    .where(layouts.c.kind == "list")
                    .values(source_json=json.dumps(layout(("name",))))
                )
                await connection.execute(
                    update(resources).values(
                        translations_json='{"en":{"common":{"ui.test":"Changed"},"entities":{}}}'
                    )
                )
            await owner.changed()
            after = await reader.current()
            assert after.revision != before.revision
            assert after.resources["translations"] == {
                "en": {"common": {"ui.test": "Changed"}, "entities": {}}
            }
            assert await queries.get(admin.id, ENTITY, "list") != expected["list"]
            await _rollback(harness, owner, after.revision)
        finally:
            await owner.close()
            await reader.close()
            await backend.close()

    run_identity_scenario(scenario)


async def _resource_reads(
    harness: IdentityHarness, reader: PresentationPublicationRuntime
) -> None:
    repository = await harness.container.get(IConfigurationRepository)
    assert isinstance(repository, ConfigurationRepository)
    repository.configure_publication(reader)
    raw = await harness.container.get(SqlAlchemyUnitOfWork)

    async def read() -> None:
        set_operation_mode(raw.session, read=True)
        with patch.object(raw.session, "execute", side_effect=AssertionError("SQL")):
            first = await repository.resources()
            first["translations"] = {"corrupt": True}
            assert (await repository.resources())["translations"] != first[
                "translations"
            ]

    await raw.execute(read)


async def _rollback(
    harness: IdentityHarness, owner: PresentationPublicationRuntime, revision: str
) -> None:
    async def operation() -> None:
        async with harness.database.engine.begin() as connection:
            await lock_calculations(connection)
            await connection.execute(
                update(resources).values(
                    translations_json='{"en":{"common":{"ui.test":"Rollback"},"entities":{}}}'
                )
            )
            raise ExpectedRollbackError

    with pytest.raises(ExpectedRollbackError):
        await operation()
    await owner.changed()
    assert (await owner.current()).revision == revision
