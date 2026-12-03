"""Current durable proof gates each process-local compiled hit."""

from __future__ import annotations

import asyncio
import subprocess
import sys
from typing import TYPE_CHECKING, cast
from unittest.mock import patch

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.public_resources import PublicResources
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.records.definitions import parse_definition
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.resources.source_archive import FileSourceArchive
from tests.test_identity_postgres import run_identity_scenario
from tests.test_registry_publication_stamp_postgres import document, publish

if TYPE_CHECKING:
    from pathlib import Path

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration

_PROCESS_READER = """
import asyncio,sys
from sqlalchemy.ext.asyncio import AsyncSession,create_async_engine
from mp_crm.records.registry import Registry
async def main():
    engine=create_async_engine(sys.argv[1])
    registry=Registry()
    try:
        for _ in range(2):
            async with AsyncSession(engine) as session:
                row=await registry.get(session,'Cached')
                print(str(row.field('name').required),flush=True)
            if not sys.stdin.readline():
                break
    finally:
        await engine.dispose()
if sys.platform=='win32':
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
asyncio.run(main())
"""


def start_reader(url: str) -> subprocess.Popen[str]:
    return subprocess.Popen(  # noqa: S603 - fixed test Python and code, disposable DSN
        [sys.executable, "-u", "-c", _PROCESS_READER, url],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


def test_running_other_process_rechecks_stamp_after_publication() -> None:
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Cached"),))
        process = await asyncio.to_thread(
            start_reader, h.settings.database_url.get_secret_value()
        )
        assert process.stdout is not None
        assert process.stdin is not None
        try:
            assert await asyncio.to_thread(process.stdout.readline) == "True\n"
            await publish(h, (document("Cached", required=False),))
            process.stdin.write("next\n")
            process.stdin.flush()
            assert await asyncio.to_thread(process.stdout.readline) == "False\n"
            process.stdin.close()
            assert await asyncio.to_thread(process.wait, 10) == 0
        finally:
            if process.poll() is None:
                process.kill()
                await asyncio.to_thread(process.wait, 10)
            process.stdout.close()
            if process.stderr is not None:
                process.stderr.close()

    run_identity_scenario(scenario)


def test_hit_cross_owner_publication_aba_and_mutable_isolation() -> None:
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Cached"),))
        first_process, second_process = Registry(), Registry()

        async def read(registry: Registry) -> bool:
            async with AsyncSession(h.database.engine) as session:
                value = await registry.get(session, "Cached")
                return value.field("name").required

        assert await read(first_process)
        assert await read(second_process)
        with patch.object(
            Registry, "definition_from_snapshot", side_effect=AssertionError
        ):
            assert await read(first_process)
            assert await read(second_process)
        await publish(h, (document("Cached", required=False),))
        assert not await read(first_process)
        assert not await read(second_process)
        await publish(h, (document("Cached"),))
        assert await read(first_process)
        assert await read(second_process)

    run_identity_scenario(scenario)


def test_resource_and_layout_only_publications_bypass_metadata_l1(
    tmp_path: Path,
) -> None:
    async def scenario(h: IdentityHarness) -> None:
        admin = await h.bootstrap()
        service = ConfigurationAdministration(
            await h.container.get(IUnitOfWork),
            await h.container.get(AdministrativeAuthorization),
            await h.container.get(IConfigurationRepository),
            FileSourceArchive(tmp_path),
            await h.container.get(SystemCatalogue),
        )

        async def publish_bundle(bundle: dict[str, object]) -> None:
            plan = await service.preview(admin.id, bundle)
            await service.publish(
                admin.id,
                bundle,
                expected_revision=str(plan["baseRevision"]),
                expected_source_digest=str(plan["sourceDigest"]),
            )

        initial = cast("dict[str, object]", (await service.export(admin.id))["bundle"])
        business = document("ConfigItem")
        cast("dict[str, object]", business["fields"])["priority"] = {"type": "integer"}
        cast("list[object]", initial["entities"]).append(business)
        await publish_bundle(initial)
        registry = await h.container.get(Registry)
        resources = await h.container.get(PublicResources)
        layouts = await h.container.get(LayoutQueries)
        async with AsyncSession(h.database.engine) as session:
            await registry.catalogue(session)
            before = await registry.publication_stamp(session)
        await resources.translations(admin.id, "en")
        await layouts.get(admin.id, "ConfigItem", "list")
        exported = await service.export(admin.id)
        bundle = cast("dict[str, object]", exported["bundle"])
        bundle["navigation"] = []
        bundle["translations"] = {
            "en": {"common": {"ui.cacheTest": "Current"}, "entities": {}}
        }
        sources = cast("list[dict[str, object]]", bundle["layouts"])
        sources[:] = [
            item
            for item in sources
            if not (item["entity"] == "ConfigItem" and item["kind"] == "list")
        ]
        sources.append(
            {
                "formatVersion": 3,
                "entity": "ConfigItem",
                "kind": "list",
                "blocks": [
                    {
                        "key": "main",
                        "rows": [
                            {
                                "key": "row",
                                "columns": [{"key": "column", "fields": ["priority"]}],
                            }
                        ],
                    }
                ],
            }
        )
        await publish_bundle(bundle)
        async with AsyncSession(h.database.engine) as session:
            assert await registry.publication_stamp(session) == before
        translations = await resources.translations(admin.id, "en")
        assert "Current" in str(translations)
        assert (await resources.navigation(admin.id))["entries"] == []
        layout = await layouts.get(admin.id, "ConfigItem", "list")
        assert "priority" in str(layout["blocks"])
        assert "name" not in str(layout["blocks"])

    run_identity_scenario(scenario)


def test_uncommitted_publication_bypasses_and_rollback_does_not_poison() -> None:
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Cached"),))
        registry = await h.container.get(Registry)
        async with AsyncSession(h.database.engine) as session:
            assert (await registry.get(session, "Cached")).field("name").required
        applier = await h.container.get(SchemaApplier)
        async with AsyncSession(h.database.engine) as session:
            connection = await session.connection()
            await applier.apply_definitions(
                connection, [parse_definition(document("Cached", required=False))]
            )
            assert not (await registry.get(session, "Cached")).field("name").required
            await session.rollback()
        async with AsyncSession(h.database.engine) as session:
            assert (await registry.get(session, "Cached")).field("name").required

    run_identity_scenario(scenario)


@pytest.mark.parametrize("damage", ["missing", "malformed"])
def test_marker_failure_uses_current_bulk_read(damage: str) -> None:
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Cached"),))
        registry = await h.container.get(Registry)
        async with AsyncSession(h.database.engine) as session:
            await registry.all(session)
        async with h.database.engine.begin() as connection:
            if damage == "malformed":
                await connection.execute(
                    text(
                        "ALTER TABLE mp_registry_publication "
                        "DROP CONSTRAINT ck_registry_publication_source"
                    )
                )
            await connection.execute(
                text(
                    "DROP TABLE mp_registry_publication"
                    if damage == "missing"
                    else "UPDATE mp_registry_publication SET source_revision = 'broken'"
                )
            )
        async with AsyncSession(h.database.engine) as session:
            assert (await registry.get(session, "Cached")).field("name").required

    run_identity_scenario(scenario)


def test_cancelled_sql_rolls_back_without_registry_cleanup_reconnecting() -> None:
    async def scenario(h: IdentityHarness) -> None:
        started = asyncio.Event()

        async def cancellable_read() -> None:
            async with h.database.engine.begin() as connection:
                started.set()
                await connection.execute(text("SELECT pg_sleep(60)"))

        task = asyncio.create_task(cancellable_read())
        await started.wait()
        # Let psycopg enter the in-flight statement before cancellation.
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        # The invalid connection is discarded; the same owner can reconnect.
        async with h.database.engine.begin() as connection:
            assert await connection.scalar(text("SELECT 1")) == 1

    run_identity_scenario(scenario)
