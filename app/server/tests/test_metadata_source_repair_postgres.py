"""Explicit apply restores forbidden types and publishes other valid edits together."""

from __future__ import annotations

import json
from copy import deepcopy
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.errors import ConfigurationConflictError
from mp_crm.records.errors import DefinitionError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import BUSINESS, setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario
from tests.test_schema_evolution_postgres import (
    apply_test_definitions,
    business_definition,
)

if TYPE_CHECKING:
    from pathlib import Path

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def fields(document: dict[str, object]) -> dict[str, dict[str, object]]:
    return cast("dict[str, dict[str, object]]", document["fields"])


def test_cli_preview_is_readonly_and_apply_repairs_only_type(tmp_path: Path) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = business_definition()
        await apply_test_definitions(harness, source)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        row = await writer.create("SchemaExample", {"name": "Survivor", "quantity": 5})
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            before = await registry.get(connection, "SchemaExample")
        candidate = deepcopy(source)
        fields(candidate)["quantity"].update(type="unknown_type", hidden=True)
        fields(candidate)["newField"] = {"type": "short_text"}
        path = tmp_path / "SchemaExample.json"
        raw = json.dumps(candidate, indent=2).encode()
        path.write_bytes(raw)
        applier = await harness.container.get(SchemaApplier)
        with pytest.raises(DefinitionError):
            await applier.preview(tmp_path)
        assert path.read_bytes() == raw
        assert await applier.apply(tmp_path) == ["SchemaExample"]
        assert path.read_bytes() == raw.replace(b'"unknown_type"', b'"integer"')
        async with harness.database.engine.connect() as connection:
            after = await registry.get(connection, "SchemaExample")
        assert after.id == before.id
        assert after.field("quantity").id == before.field("quantity").id
        assert after.field("quantity").hidden is True
        assert after.field("newField").type == "short_text"
        current = await reader.get("SchemaExample", row.id)
        assert current.values["quantity"] == row.values["quantity"]
        assert current.version == row.version

    run_identity_scenario(scenario)


def test_repaired_cli_source_still_rejects_other_invalid_edits_atomically(
    tmp_path: Path,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = business_definition()
        await apply_test_definitions(harness, source)
        writer = await harness.container.get(RecordWriter)
        rows = [
            await writer.create("SchemaExample", {"name": name, "quantity": 5})
            for name in ("First", "Second")
        ]
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            before = await registry.get(connection, "SchemaExample")
        candidate = deepcopy(source)
        fields(candidate)["quantity"].update(type="date", hidden=True)
        candidate["indexes"] = [
            {"key": "quantityUnique", "fields": ["quantity"], "unique": True}
        ]
        raw = json.dumps(candidate, indent=2).encode()
        path = tmp_path / "SchemaExample.json"
        path.write_bytes(raw)
        applier = await harness.container.get(SchemaApplier)
        with pytest.raises(DefinitionError):
            await applier.apply(tmp_path)
        assert path.read_bytes() == raw.replace(b'"type": "date"', b'"type": "integer"')
        async with harness.database.engine.connect() as connection:
            assert await registry.get(connection, "SchemaExample") == before
        reader = await harness.container.get(RecordReader)
        assert [await reader.get("SchemaExample", row.id) for row in rows] == rows

    run_identity_scenario(scenario)


def test_http_import_restores_existing_type_and_applies_other_properties(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        root = "/api/admin/configuration"
        exported = (await client.get(root + "/export")).json()
        bundle = exported["bundle"]
        entity = next(item for item in bundle["entities"] if item["key"] == BUSINESS)
        entity["fields"]["priority"].update(type="unknown", hidden=True)
        entity["fields"]["note"] = {"type": "short_text"}
        plan_response = await client.post(
            root + "/plan", json={"bundle": bundle}, headers=case.admin_headers
        )
        assert plan_response.status_code == HTTPStatus.OK, plan_response.text
        plan = plan_response.json()
        published = await client.post(
            root + "/publish",
            headers=case.admin_headers,
            json={
                "bundle": bundle,
                "expectedRevision": plan["baseRevision"],
                "expectedSourceDigest": plan["sourceDigest"],
            },
        )
        assert published.status_code == HTTPStatus.OK, published.text
        current = (await client.get(root + "/export")).json()
        installed = next(
            item for item in current["bundle"]["entities"] if item["key"] == BUSINESS
        )
        assert installed["fields"]["priority"]["type"] == "integer"
        assert installed["fields"]["priority"]["hidden"] is True
        assert installed["fields"]["note"]["type"] == "short_text"
        assert current["revision"] == plan["sourceDigest"]

    run_http_scenario(scenario)


def test_import_normalizes_types_and_publishes_same_attempt(
    tmp_path: Path,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, business_definition())
        harness.settings.configuration_source_root = tmp_path
        service = await harness.container.get(ConfigurationAdministration)
        exported = await service.export(admin.id)
        candidate = deepcopy(cast("dict[str, object]", exported["bundle"]))
        entity = next(
            item
            for item in cast("list[dict[str, object]]", candidate["entities"])
            if item["key"] == "SchemaExample"
        )
        fields(entity)["quantity"].update(type="date", hidden=True)
        candidate["navigation"] = []
        raw = json.dumps(candidate, indent=2).encode()
        path = tmp_path / "metadata/objects/SchemaExample/fields.json"
        original = path.read_bytes() if path.exists() else None
        unrelated = tmp_path / "unrelated.json"
        unrelated.write_bytes(raw)
        # Planning describes the effective corrected bundle without changing files
        # or mutating the caller's candidate.
        plan = await service.preview(admin.id, candidate)
        assert (path.read_bytes() if path.exists() else None) == original
        assert json.dumps(candidate, indent=2).encode() == raw
        with pytest.raises(ConfigurationConflictError):
            await service.publish(
                admin.id,
                candidate,
                expected_revision=str(exported["revision"]),
                expected_source_digest="0" * 64,
            )
        assert (path.read_bytes() if path.exists() else None) == original
        result = await service.publish(
            admin.id,
            candidate,
            expected_revision=str(plan["baseRevision"]),
            expected_source_digest=str(plan["sourceDigest"]),
        )
        assert result["applied"] is True
        current = await service.export(admin.id)
        published = ConfigurationBundle.parse(current["bundle"])
        definition = next(
            item for item in published.definitions if item.key == "SchemaExample"
        )
        assert definition.field("quantity").type == "integer"
        assert definition.field("quantity").hidden is True
        assert current["revision"] == plan["sourceDigest"]
        assert json.loads(path.read_bytes())["quantity"]["type"] == "integer"
        assert json.loads(path.read_bytes())["quantity"]["hidden"] is True
        assert unrelated.read_bytes() == raw
        # Stale clients cannot repair a file using an obsolete installed baseline.
        path.write_bytes(raw)
        with pytest.raises(ConfigurationConflictError):
            await service.publish(
                admin.id,
                candidate,
                expected_revision="0" * 64,
                expected_source_digest=str(plan["sourceDigest"]),
            )
        assert path.read_bytes() == raw

    run_identity_scenario(scenario)
