"""Integration acceptance for resetting one custom layout to automatic presentation."""

from __future__ import annotations

from copy import deepcopy
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.resources.source_archive import FileSourceArchive
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from pathlib import Path
    from uuid import UUID

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def _entity() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "persistence": "physical",
        "key": "LayoutItem",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "priority": {"type": "integer"},
        },
    }


def _layout() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "entity": "LayoutItem",
        "kind": "detail",
        "blocks": [
            {
                "key": "main",
                "rows": [
                    {
                        "key": "mainRow",
                        "columns": [
                            {"key": "mainColumn", "fields": ["name", "priority"]}
                        ],
                    }
                ],
            }
        ],
    }


async def _service(harness: IdentityHarness, root: Path) -> ConfigurationAdministration:
    return ConfigurationAdministration(
        await harness.container.get(IUnitOfWork),
        await harness.container.get(AdministrativeAuthorization),
        await harness.container.get(IConfigurationRepository),
        FileSourceArchive(root),
        await harness.container.get(SystemCatalogue),
    )


async def _publish(
    service: ConfigurationAdministration, actor: UUID, bundle: dict[str, object]
) -> None:
    plan = await service.preview(actor, bundle)
    await service.publish(
        actor,
        bundle,
        expected_revision=str(plan["baseRevision"]),
        expected_source_digest=str(plan["sourceDigest"]),
    )


def test_omitting_layout_resets_it_without_removing_entity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path)
        exported = await service.export(admin.id)
        bundle = deepcopy(cast("dict[str, object]", exported["bundle"]))
        cast("list[object]", bundle["entities"]).append(_entity())
        cast("list[object]", bundle["layouts"]).append(_layout())
        await _publish(service, admin.id, bundle)

        current = await service.export(admin.id)

        def unexpected_schema_call(*_args: object, **_kwargs: object) -> None:
            pytest.fail("Presentation-only save entered physical schema publication")

        monkeypatch.setattr(
            SchemaApplier, "preview_definitions", unexpected_schema_call
        )
        monkeypatch.setattr(SchemaApplier, "apply_definitions", unexpected_schema_call)
        reset = deepcopy(cast("dict[str, object]", current["bundle"]))
        reset["layouts"] = [
            item
            for item in cast("list[dict[str, object]]", reset["layouts"])
            if not (item["entity"] == "LayoutItem" and item["kind"] == "detail")
        ]
        plan = await service.preview(admin.id, reset)
        details = cast("dict[str, object]", plan["plan"])
        removals = cast("list[dict[str, object]]", details["layoutRemovals"])
        assert removals == [{"entity": "LayoutItem", "kind": "detail"}]
        await service.publish(
            admin.id,
            reset,
            expected_revision=str(plan["baseRevision"]),
            expected_source_digest=str(plan["sourceDigest"]),
        )

        final = cast("dict[str, object]", (await service.export(admin.id))["bundle"])
        assert any(
            item["key"] == "LayoutItem"
            for item in cast("list[dict[str, object]]", final["entities"])
        )
        assert not any(
            item["entity"] == "LayoutItem" and item["kind"] == "detail"
            for item in cast("list[dict[str, object]]", final["layouts"])
        )

    run_identity_scenario(scenario)


def test_identity_schema_reapply_preserves_user_layouts(tmp_path: Path) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await _service(harness, tmp_path)
        exported = await service.export(admin.id)
        bundle = deepcopy(cast("dict[str, object]", exported["bundle"]))
        cast("list[object]", bundle["entities"]).append(_entity())
        cast("list[object]", bundle["layouts"]).append(_layout())
        await _publish(service, admin.id, bundle)

        before_reapply = cast(
            "dict[str, object]", (await service.export(admin.id))["bundle"]
        )
        assert await (await harness.container.get(IdentitySchema)).apply() is False

        final = cast("dict[str, object]", (await service.export(admin.id))["bundle"])
        saved = cast("list[dict[str, object]]", final["layouts"])
        assert next(
            item
            for item in saved
            if item["entity"] == "LayoutItem" and item["kind"] == "detail"
        ) == next(
            item
            for item in cast("list[dict[str, object]]", before_reapply["layouts"])
            if item["entity"] == "LayoutItem" and item["kind"] == "detail"
        )

    run_identity_scenario(scenario)
