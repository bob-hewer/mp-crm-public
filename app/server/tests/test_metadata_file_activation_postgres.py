"""Acceptance for file activation, publication fences and migration selection."""

import json

import pytest

from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.errors import (
    ConfigurationConflictError,
    SchemaRebuildRequiredError,
)
from tests.test_configuration_postgres import (
    publish_configuration,
    sample_configuration,
)
from tests.test_identity_postgres import IdentityHarness, run_identity_scenario

pytestmark = pytest.mark.integration


def test_manual_field_requires_rebuild_and_ui_preserves_unrelated_disk_edits() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        service = await harness.container.get(ConfigurationAdministration)
        root = harness.settings.configuration_source_root
        assert root is not None
        await publish_configuration(
            service, admin.id, await sample_configuration(service, admin.id)
        )
        path = root / "metadata/objects/ConfigItem/fields.json"
        source = json.loads(path.read_bytes())
        source["note"] = {"type": "short_text"}
        path.write_text(json.dumps(source, indent=2), encoding="utf-8")
        exported = await service.export(admin.id)
        applied = await service.save_resources(
            admin.id,
            str(exported["revision"]),
            {"navigation/main.json": []},
            frozenset(),
        )
        assert applied["changed"]
        assert json.loads(path.read_bytes()) == source
        with pytest.raises(SchemaRebuildRequiredError, match="ConfigItem"):
            await service.apply_files(admin.id, rebuild=False)
        assert (await service.export(admin.id))["revision"] == applied["revision"]
        rebuilt = await service.apply_files(admin.id, rebuild=True)
        assert rebuilt["changed"]
        assert not (await service.apply_files(admin.id, rebuild=False))["changed"]
        menu = root / "metadata/navigation/main.json"
        menu.write_text("null")
        with pytest.raises(ConfigurationConflictError):
            await service.save_resources(
                admin.id,
                str(rebuilt["revision"]),
                {"navigation/main.json": None},
                frozenset(),
            )
        assert menu.read_text() == "null"

    run_identity_scenario(scenario, timeout=100)
