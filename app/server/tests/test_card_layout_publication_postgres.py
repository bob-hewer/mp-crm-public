"""Shared mini-table presets use native publication and revision fencing."""

from __future__ import annotations

from copy import deepcopy
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.errors import ConfigurationConflictError
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.errors import RecordError
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.resources.source_archive import FileSourceArchive
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from pathlib import Path
    from uuid import UUID

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def _objects() -> list[dict[str, object]]:
    return [
        {
            "formatVersion": 2,
            "persistence": "physical",
            "key": "CardServiceItem",
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}},
        },
        {
            "formatVersion": 2,
            "persistence": "physical",
            "key": "CardOrder",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "services": {"type": "relation_many"},
            },
            "relations": {
                "services": {
                    "kind": "many_to_many",
                    "sourceField": "services",
                    "target": "CardServiceItem",
                },
            },
        },
    ]


def _layouts() -> list[dict[str, object]]:
    base: dict[str, object] = {
        "formatVersion": 4,
        "kind": "detail",
        "left": [],
        "startTab": "details",
        "tabs": [{"id": "details", "widgets": []}],
    }
    return [
        {
            **deepcopy(base),
            "entity": "CardServiceItem",
            "miniTablePresets": {
                "shared": {
                    "name": "Services",
                    "columns": ["name"],
                    "widths": {"name": 160},
                },
            },
        },
        {
            **deepcopy(base),
            "entity": "CardOrder",
            "tabs": [
                {
                    "id": "details",
                    "widgets": [
                        {
                            "id": "services",
                            "kind": "relation",
                            "field": "services",
                            "x": 0,
                            "y": 0,
                            "width": 12,
                            "height": 4,
                            "view": {"views": ["table"], "widths": {"name": 680}},
                            "miniTable": {"presets": {"CardServiceItem": "shared"}},
                        }
                    ],
                }
            ],
        },
        {
            "formatVersion": 3,
            "entity": "CardServiceItem",
            "kind": "list",
            "blocks": [
                {
                    "key": "main",
                    "rows": [
                        {
                            "key": "row",
                            "columns": [
                                {"key": "name", "fields": ["name"], "width": 1480},
                            ],
                        }
                    ],
                }
            ],
        },
    ]


def _projection_layout() -> dict[str, object]:
    def field(identifier: str) -> dict[str, object]:
        return {
            "id": identifier,
            "kind": "field",
            "field": "service.name",
            "x": 0,
            "y": 0,
            "width": 12,
            "height": 1,
        }

    return {
        "formatVersion": 5,
        "kind": "detail",
        "entity": "CardOrder",
        "main": {
            "id": "main",
            "kind": "group",
            "x": 0,
            "y": 0,
            "width": 12,
            "height": 1,
            "children": [field("main-field")],
        },
        "startTab": "details",
        "tabs": [
            {
                "id": key,
                "expandedOnOpen": key == "details",
                "widgets": [field(key + "-field")],
                "rows": [{"id": key + "-row", "widgetIds": [key + "-field"]}],
            }
            for key in ("details", "summary")
        ],
        "startCardTab": "main-tab",
        "cardTabs": [{"id": "main-tab", "sectionIds": ["details", "summary"]}],
    }


def test_publish_and_read_related_field_in_multiple_sections(tmp_path: Path) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = ConfigurationAdministration(
            await harness.container.get(IUnitOfWork),
            await harness.container.get(AdministrativeAuthorization),
            await harness.container.get(IConfigurationRepository),
            FileSourceArchive(tmp_path),
            await harness.container.get(SystemCatalogue),
        )
        exported = await service.export(admin.id)
        bundle = deepcopy(cast("dict[str, object]", exported["bundle"]))
        entities = _objects()
        order = entities[1]
        cast("dict[str, object]", order["fields"])["service"] = {"type": "relation"}
        cast("dict[str, object]", order["relations"])["service"] = {
            "kind": "many_to_one",
            "sourceField": "service",
            "target": "CardServiceItem",
        }
        cast("list[object]", bundle["entities"]).extend(entities)
        source = _projection_layout()
        source["fullLayout"] = {
            key: deepcopy(source[key])
            for key in ("main", "startTab", "tabs", "startCardTab", "cardTabs")
        }
        cast("list[object]", bundle["layouts"]).append(source)
        await _publish(service, admin.id, bundle)
        saved = cast("dict[str, object]", (await service.export(admin.id))["bundle"])
        assert source in cast("list[object]", saved["layouts"])
        queries = await harness.container.get(AuthorizedMetadata)
        result = await queries.get(admin.id, "CardOrder", include_detail_layout=True)
        layout = cast("dict[str, object]", result["detailLayout"])
        assert layout["tabs"] == source["tabs"]
        assert layout["main"] == source["main"]
        full = cast("dict[str, object]", layout["fullLayout"])
        assert full["tabs"] == source["tabs"]

    run_identity_scenario(scenario)


def _target(bundle: dict[str, object]) -> dict[str, object]:
    return next(
        item
        for item in cast("list[dict[str, object]]", bundle["layouts"])
        if item["entity"] == "CardServiceItem" and item["kind"] == "detail"
    )


async def _publish(
    service: ConfigurationAdministration,
    actor: UUID,
    bundle: dict[str, object],
) -> None:
    plan = await service.preview(actor, bundle)
    await service.publish(
        actor,
        bundle,
        expected_revision=str(plan["baseRevision"]),
        expected_source_digest=str(plan["sourceDigest"]),
    )


def test_preset_publication_conflict_and_referenced_removal_preserve_saved_state(
    tmp_path: Path,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = ConfigurationAdministration(
            await harness.container.get(IUnitOfWork),
            await harness.container.get(AdministrativeAuthorization),
            await harness.container.get(IConfigurationRepository),
            FileSourceArchive(tmp_path),
            await harness.container.get(SystemCatalogue),
        )
        exported = await service.export(admin.id)
        bundle = deepcopy(cast("dict[str, object]", exported["bundle"]))
        cast("list[object]", bundle["entities"]).extend(_objects())
        cast("list[object]", bundle["layouts"]).extend(_layouts())
        await _publish(service, admin.id, bundle)
        current = await service.export(admin.id)
        first = deepcopy(cast("dict[str, object]", current["bundle"]))
        second = deepcopy(first)
        _target(first)["miniTablePresets"] = {
            "shared": {
                "name": "Services",
                "columns": ["name"],
                "widths": {"name": 320},
            },
        }
        stale_plan = await service.preview(admin.id, second)
        await _publish(service, admin.id, first)
        with pytest.raises(ConfigurationConflictError):
            await service.publish(
                admin.id,
                second,
                expected_revision=str(stale_plan["baseRevision"]),
                expected_source_digest=str(stale_plan["sourceDigest"]),
            )
        saved = await service.export(admin.id)
        saved_layouts = cast(
            "list[dict[str, object]]",
            cast("dict[str, object]", saved["bundle"])["layouts"],
        )
        table = next(
            item
            for item in saved_layouts
            if item["entity"] == "CardServiceItem" and item["kind"] == "list"
        )
        assert table == _layouts()[2]
        order = next(
            item
            for item in saved_layouts
            if item["entity"] == "CardOrder" and item["kind"] == "detail"
        )
        sections = cast("list[dict[str, object]]", order["tabs"])
        widget = cast("list[dict[str, object]]", sections[0]["widgets"])[0]
        assert cast("dict[str, object]", widget["view"])["widths"] == {"name": 680}
        queries = await harness.container.get(AuthorizedMetadata)
        descriptor = await queries.get(
            admin.id, "CardServiceItem", include_detail_layout=True
        )
        assert (
            cast("dict[str, object]", descriptor["detailLayout"])["miniTablePresets"]
            == _target(first)["miniTablePresets"]
        )
        removing = deepcopy(cast("dict[str, object]", saved["bundle"]))
        _target(removing).pop("miniTablePresets")
        with pytest.raises(RecordError, match="unavailable preset"):
            await service.preview(admin.id, removing)
        assert await service.export(admin.id) == saved
        assert (
            _target(cast("dict[str, object]", saved["bundle"]))["miniTablePresets"]
            == _target(first)["miniTablePresets"]
        )

    run_identity_scenario(scenario)
