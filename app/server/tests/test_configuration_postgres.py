"""Deferred integration acceptance for guarded full-source publication."""

from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import select, text

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.errors import (
    ConfigurationConflictError,
    ConfigurationInvalidError,
    ConfigurationUnavailableError,
)
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.configuration.tables import resources
from mp_crm.records.registry import Registry
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.resources.source_archive import FileSourceArchive
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from pathlib import Path


if TYPE_CHECKING:
    from uuid import UUID

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def _business() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "persistence": "physical",
        "key": "ConfigItem",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "priority": {"type": "integer"},
        },
    }


async def _service(
    harness: IdentityHarness, root: Path | None
) -> ConfigurationAdministration:
    return ConfigurationAdministration(
        await harness.container.get(IUnitOfWork),
        await harness.container.get(AdministrativeAuthorization),
        await harness.container.get(IConfigurationRepository),
        FileSourceArchive(root),
        await harness.container.get(SystemCatalogue),
    )


async def sample_configuration(
    service: ConfigurationAdministration, actor: UUID
) -> dict[str, object]:
    exported = await service.export(actor)
    bundle = cast("dict[str, object]", exported["bundle"])
    cast("list[object]", bundle["entities"]).append(_business())
    return bundle


async def publish_configuration(
    service: ConfigurationAdministration, actor: UUID, bundle: dict[str, object]
) -> dict[str, object]:
    plan = await service.preview(actor, bundle)
    return await service.publish(
        actor,
        bundle,
        expected_revision=str(plan["baseRevision"]),
        expected_source_digest=str(plan["sourceDigest"]),
    )


def test_publish_preserves_exact_source_and_readable_applied_snapshot(
    tmp_path: Path,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path)
        bundle = await sample_configuration(service, admin.id)
        result = await publish_configuration(service, admin.id, bundle)
        assert result["changed"] is True
        assert result["applied"] is True
        source = tmp_path / "metadata/objects/ConfigItem/definition.json"
        assert source.is_file()
        exported = await service.export(admin.id)
        assert exported["revision"] == result["revision"]
        assert "ConfigItem" in source.read_text(encoding="utf-8")
        async with harness.database.engine.connect() as connection:
            definition = await Registry().get(connection, "ConfigItem")
            assert definition.key == "ConfigItem"

    run_identity_scenario(scenario)


def test_cancelled_outer_restore_leaves_editable_source_and_database_at_old_revision(
    tmp_path: Path,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path)
        before = await service.export(admin.id)
        bundle = await sample_configuration(service, admin.id)
        owner = await harness.container.get(IUnitOfWork)
        path = tmp_path / "metadata/objects/ConfigItem/definition.json"

        async def restore() -> None:
            await publish_configuration(service, admin.id, bundle)
            assert not path.exists()
            raise asyncio.CancelledError

        with pytest.raises(asyncio.CancelledError):
            await owner.execute(restore)
        assert not path.exists()
        assert (await service.export(admin.id))["revision"] == before["revision"]
        store = FileSourceArchive(tmp_path)
        previous = await store.checkpoint()
        await store.recover(previous)
        assert previous.digest == before["revision"]
        assert not (tmp_path / ".publication.json").exists()
        await publish_configuration(service, admin.id, bundle)
        assert path.is_file()
        assert (await store.checkpoint()).digest != previous.digest

    run_identity_scenario(scenario)


def test_widget_groups_tabs_and_field_baselines_export_to_clean_database(
    tmp_path: Path,
) -> None:
    (tmp_path / "source").mkdir()
    (tmp_path / "target").mkdir()
    exported_bundle: dict[str, object] | None = None
    widget: dict[str, object] = {
        "formatVersion": 4,
        "entity": "ConfigItem",
        "kind": "detail",
        "main": {
            "id": "main",
            "kind": "group",
            "x": 0,
            "y": 0,
            "width": 12,
            "height": 1,
            "children": [
                {
                    "id": "name",
                    "kind": "field",
                    "field": "name",
                    "x": 0,
                    "y": 0,
                    "width": 12,
                    "height": 1,
                }
            ],
        },
        "leftWidgets": [
            {
                "id": "empty",
                "kind": "group",
                "title": "Add fields",
                "x": 0,
                "y": 0,
                "width": 6,
                "height": 2,
                "children": [],
            }
        ],
        "startTab": "second",
        "tabs": [
            {"id": "second", "title": "Second", "widgets": []},
            {
                "id": "first",
                "title": "First",
                "widgets": [
                    {
                        "id": "details",
                        "kind": "group",
                        "title": "Details",
                        "x": 2,
                        "y": 3,
                        "width": 7,
                        "height": 6,
                        "children": [
                            {
                                "id": f"details-{key}",
                                "kind": "field",
                                "field": key,
                                "x": 0,
                                "y": index,
                                "width": 12,
                                "height": 1,
                            }
                            for index, key in enumerate(("priority", "note", "enabled"))
                        ],
                    }
                ],
            },
        ],
    }
    note = {
        "type": "long_text",
        "hidden": True,
        "editability": "read_only",
        "rules": {
            "visible": [{"field": "enabled", "op": "eq", "value": True}],
            "editable": [{"field": "priority", "op": "eq", "value": 0}],
        },
    }

    async def source(harness: IdentityHarness) -> None:
        nonlocal exported_bundle
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path / "source")
        bundle = await sample_configuration(service, admin.id)
        entity = next(
            item
            for item in cast("list[dict[str, object]]", bundle["entities"])
            if item["key"] == "ConfigItem"
        )
        fields = cast("dict[str, object]", entity["fields"])
        fields["note"] = note
        fields["enabled"] = {"type": "boolean"}
        fields["priority"] = {
            "type": "integer",
            "required": True,
            "rules": {
                "required": [{"field": "enabled", "op": "eq", "value": True}],
            },
        }
        cast("list[object]", bundle["layouts"]).append(widget)
        await publish_configuration(service, admin.id, bundle)
        exported_bundle = deepcopy(
            cast("dict[str, object]", (await service.export(admin.id))["bundle"])
        )

    async def target(harness: IdentityHarness) -> None:
        assert exported_bundle is not None
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path / "target")
        await publish_configuration(service, admin.id, exported_bundle)
        exported = cast("dict[str, object]", (await service.export(admin.id))["bundle"])
        assert (
            next(
                item
                for item in cast("list[dict[str, object]]", exported["layouts"])
                if item["entity"] == "ConfigItem"
            )
            == widget
        )
        async with harness.database.engine.connect() as connection:
            definition = await Registry().get(connection, "ConfigItem")
            field = next(field for field in definition.fields if field.key == "note")
            assert field.hidden is True
            assert field.editability == "read_only"
            assert field.rules == note["rules"]

    run_identity_scenario(source)
    run_identity_scenario(target)


def test_calendar_export_publishes_on_clean_database(tmp_path: Path) -> None:
    source_root = tmp_path / "source"
    target_root = tmp_path / "target"
    source_root.mkdir()
    target_root.mkdir()
    calendar = {
        "enabled": True,
        "startField": "startsAt",
        "endField": "endsAt",
        "durationField": "elapsed",
        "defaultView": "month",
    }
    exported_bundle: dict[str, object] | None = None
    source_field_ids: tuple[UUID, ...] = ()

    async def source(harness: IdentityHarness) -> None:
        nonlocal exported_bundle, source_field_ids
        admin = await harness.bootstrap()
        service = await _service(harness, source_root)
        bundle = await sample_configuration(service, admin.id)
        entity = next(
            item
            for item in cast("list[dict[str, object]]", bundle["entities"])
            if item["key"] == "ConfigItem"
        )
        fields = cast("dict[str, object]", entity["fields"])
        fields["startsAt"] = {"type": "datetime"}
        fields["endsAt"] = {"type": "datetime"}
        fields["elapsed"] = {"type": "duration"}
        entity["ui"] = {"recordViews": {"calendar": calendar}}
        await publish_configuration(service, admin.id, bundle)
        exported_bundle = deepcopy(
            cast("dict[str, object]", (await service.export(admin.id))["bundle"])
        )
        async with harness.database.engine.connect() as connection:
            definition = await Registry().get(connection, "ConfigItem")
            source_field_ids = tuple(field.id for field in definition.fields)

    async def target(harness: IdentityHarness) -> None:
        assert exported_bundle is not None
        admin = await harness.bootstrap()
        service = await _service(harness, target_root)
        await publish_configuration(service, admin.id, exported_bundle)
        republished = cast(
            "dict[str, object]", (await service.export(admin.id))["bundle"]
        )
        entity = next(
            item
            for item in cast("list[dict[str, object]]", republished["entities"])
            if item["key"] == "ConfigItem"
        )
        ui = cast("dict[str, object]", entity["ui"])
        views = cast("dict[str, object]", ui["recordViews"])
        assert views["calendar"] == calendar
        async with harness.database.engine.connect() as connection:
            definition = await Registry().get(connection, "ConfigItem")
            assert tuple(field.id for field in definition.fields) != source_field_ids
            assert {field.key for field in definition.fields} >= {
                "startsAt",
                "endsAt",
                "elapsed",
            }
            snapshot = cast("dict[str, object]", json.loads(definition.snapshot))
            assert snapshot["ui"] == ui

    run_identity_scenario(source)
    run_identity_scenario(target)


def test_preview_and_disabled_publication_never_change_registry(tmp_path: Path) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await _service(harness, None)
        before = await service.export(admin.id)
        bundle = await sample_configuration(service, admin.id)
        plan = await service.preview(admin.id, bundle)
        assert plan["applied"] is False
        with pytest.raises(ConfigurationUnavailableError):
            await service.publish(
                admin.id,
                bundle,
                expected_revision=str(plan["baseRevision"]),
                expected_source_digest=str(plan["sourceDigest"]),
            )
        assert await service.export(admin.id) == before
        assert not await asyncio.to_thread(lambda: list(tmp_path.iterdir()))

    run_identity_scenario(scenario)


def test_noop_and_stale_preview_do_not_overwrite_current_configuration(
    tmp_path: Path,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path)
        bundle = await sample_configuration(service, admin.id)
        plan = await service.preview(admin.id, bundle)
        await publish_configuration(service, admin.id, bundle)

        def file_state() -> dict[Path, tuple[int, bytes]]:
            return {
                path: (path.stat().st_mtime_ns, path.read_bytes())
                for path in tmp_path.rglob("*.json")
            }

        installed = file_state()
        with pytest.raises(ConfigurationConflictError):
            await service.publish(
                admin.id,
                bundle,
                expected_revision=str(plan["baseRevision"]),
                expected_source_digest=str(plan["sourceDigest"]),
            )
        repeated = await publish_configuration(service, admin.id, bundle)
        assert repeated["changed"] is False
        assert file_state() == installed

    run_identity_scenario(scenario)


def test_outer_rollback_keeps_staged_source_inactive(tmp_path: Path) -> None:
    class DeliberateFailureError(RuntimeError):
        pass

    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path)
        before = await service.export(admin.id)
        candidate = await sample_configuration(service, admin.id)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            await publish_configuration(service, admin.id, candidate)
            raise DeliberateFailureError

        with pytest.raises(DeliberateFailureError):
            await uow.execute(operation)
        assert await service.export(admin.id) == before
        assert not (tmp_path / "metadata/objects/ConfigItem/definition.json").exists()
        store = FileSourceArchive(tmp_path)
        checkpoint = await store.checkpoint()
        assert checkpoint.digest == before["revision"]
        await store.recover(checkpoint)
        assert not (tmp_path / ".publication.json").exists()
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.execute(select(resources.c.source_digest))
            ).scalar_one() is None

    run_identity_scenario(scenario)


def test_bundle_omission_is_not_implicit_entity_deletion(tmp_path: Path) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path)
        bundle = await sample_configuration(service, admin.id)
        await publish_configuration(service, admin.id, bundle)
        previous = await service.export(admin.id)
        invalid = deepcopy(cast("dict[str, object]", previous["bundle"]))
        invalid["entities"] = [
            item
            for item in cast("list[dict[str, object]]", invalid["entities"])
            if item["key"] != "ConfigItem"
        ]
        with pytest.raises(ConfigurationInvalidError):
            await service.preview(admin.id, invalid)
        assert await service.export(admin.id) == previous

    run_identity_scenario(scenario)


def test_two_publishers_from_same_revision_cannot_lose_an_update(
    tmp_path: Path,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path)
        first = await sample_configuration(service, admin.id)
        second = deepcopy(first)
        second["navigation"] = []
        first_plan = await service.preview(admin.id, first)
        second_plan = await service.preview(admin.id, second)
        results = await asyncio.gather(
            service.publish(
                admin.id,
                first,
                expected_revision=str(first_plan["baseRevision"]),
                expected_source_digest=str(first_plan["sourceDigest"]),
            ),
            service.publish(
                admin.id,
                second,
                expected_revision=str(second_plan["baseRevision"]),
                expected_source_digest=str(second_plan["sourceDigest"]),
            ),
            return_exceptions=True,
        )
        assert sum(isinstance(value, dict) for value in results) == 1
        assert (
            sum(isinstance(value, ConfigurationConflictError) for value in results) == 1
        )
        current = await service.export(admin.id)
        assert current["revision"] in {
            first_plan["sourceDigest"],
            second_plan["sourceDigest"],
        }

    run_identity_scenario(scenario)


def test_publish_kanban_color_after_warming_session_registry(tmp_path: Path) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path)
        bundle = await sample_configuration(service, admin.id)
        entities = cast("list[dict[str, object]]", bundle["entities"])
        business = next(item for item in entities if item["key"] == "ConfigItem")
        fields = cast("dict[str, object]", business["fields"])
        fields["status"] = {
            "type": "enum",
            "config": {
                "options": [{"key": "todo", "label": "Todo", "color": "#123456"}]
            },
        }
        business["ui"] = {
            "recordViews": {"kanban": {"enabled": True, "statusField": "status"}}
        }
        await publish_configuration(service, admin.id, bundle)
        exported = await service.export(admin.id)
        bundle = cast("dict[str, object]", exported["bundle"])
        business = next(
            item
            for item in cast("list[dict[str, object]]", bundle["entities"])
            if item["key"] == "ConfigItem"
        )
        ui = cast("dict[str, object]", business["ui"])
        views = cast("dict[str, object]", ui["recordViews"])
        cast("dict[str, object]", views["kanban"])["colorColumns"] = True
        result = await publish_configuration(service, admin.id, bundle)
        assert result["changed"] is True
        assert (await service.export(admin.id))["bundle"] == bundle

    run_identity_scenario(scenario)


def test_deployment_recovers_committed_unfinished_publication(tmp_path: Path) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        (tmp_path / "live").mkdir()
        (tmp_path / "restarted").mkdir()
        service = await _service(harness, tmp_path / "live")
        previous = await service.export(admin.id)
        before = ConfigurationBundle.parse(previous["bundle"], installed=True)
        candidate = await sample_configuration(service, admin.id)

        # The second source tree simulates the state at process loss after SQL commit.
        crashed = FileSourceArchive(tmp_path / "restarted")
        await crashed.recover(before)
        await publish_configuration(service, admin.id, candidate)
        current = await service.export(admin.id)
        after = ConfigurationBundle.parse(current["bundle"], installed=True)
        await crashed.prepare(before, after)
        assert (tmp_path / "restarted/.publication.json").is_file()
        await (await migrator(harness)).migrate("99.0.0", metadata_sources=crashed)
        assert await crashed.checkpoint() == after
        assert not (tmp_path / "restarted/.publication.json").exists()

    run_identity_scenario(scenario)


def test_deployment_rejects_bad_checkpoint_before_migrating(tmp_path: Path) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path)
        exported = await service.export(admin.id)
        current = ConfigurationBundle.parse(exported["bundle"], installed=True)
        store = FileSourceArchive(tmp_path)
        await store.recover(current)
        pointer = tmp_path / ".applied.json"
        pointer.write_text(json.dumps({"formatVersion": 4, "sourceDigest": "0" * 64}))
        query = text("SELECT to_regclass('mp_deployment_release')")
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(query) is None
        with pytest.raises(ConfigurationUnavailableError):
            await (await migrator(harness)).migrate("99.0.0", metadata_sources=store)
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(query) is None
        assert not (tmp_path / ".publication.json").exists()

    run_identity_scenario(scenario)
