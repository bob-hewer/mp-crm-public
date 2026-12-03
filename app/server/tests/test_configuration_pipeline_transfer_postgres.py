"""Actual fresh-database owner transfer through common configuration HTTP/UoW."""

from __future__ import annotations

import json
from copy import deepcopy
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.pipelines import configuration, history
from mp_crm.pipelines.administration import PipelineAdministration
from mp_crm.pipelines.metadata import default_pipeline, policy_revision
from mp_crm.pipelines.models import PipelineConfiguration
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import BUSINESS, setup_access_scenario
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_configuration_http import (  # pyright: ignore[reportPrivateUsage]
    ROOT,
    _publication,  # pyright: ignore[reportPrivateUsage]
)
from tests.test_configuration_pipelines import owner_model, portable_bundle

if TYPE_CHECKING:
    from pathlib import Path
    from uuid import UUID

    import httpx
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.publication_options import PublicationOptions
    from tests.test_access_postgres import Case
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_configuration_import_can_bind_a_pipeline_to_its_new_workflow_draft() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, _user = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        current = (await client.get(ROOT + "/export")).json()["bundle"]
        imported = portable_bundle()
        workflow_id = str(uuid4())
        transitions = cast(
            "list[dict[str, object]]", owner_model(imported)["transitions"]
        )
        transitions[0]["workflowIds"] = [workflow_id]
        sync_policy(imported)
        candidate = current | {
            "entities": current["entities"] + imported["entities"],
            "pipelines": imported["pipelines"],
        }
        rejected = await client.post(
            ROOT + "/plan", headers=headers, json={"bundle": candidate}
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        candidate["workflows"].append(
            {
                "id": workflow_id,
                "name": "Transition workflow",
                "draft": {
                    "trigger": {
                        "kind": "pipeline_transition",
                        "object_key": "PipelineExample",
                    }
                },
            }
        )
        response = await _publication(client, candidate, headers)
        assert response.status_code == HTTPStatus.OK, response.text
        exported = (await client.get(ROOT + "/export")).json()["bundle"]
        assert exported["workflows"] == candidate["workflows"]

    run_http_scenario(scenario)


async def populated_owner(harness: IdentityHarness, case: Case) -> None:
    service = await harness.container.get(PipelineAdministration)
    result = await service.activate(case.admin_id, BUSINESS, None)
    config = PipelineConfiguration.model_validate(
        {key: value for key, value in result.items() if key != "revision"}
    )
    async with harness.database.engine.connect() as connection:
        definition = await (await harness.container.get(Registry)).get(
            connection, BUSINESS
        )
    model = default_pipeline(definition, config.status_field).model_copy(
        update={"key": "alternate", "name": "Alternative", "is_default": False}
    )
    raw = config.model_copy(update={"pipelines": (config.default, model)}).model_dump(
        mode="json", by_alias=True
    )
    models = cast("list[dict[str, object]]", raw["pipelines"])
    stages = cast("list[dict[str, object]]", models[0]["stages"])
    normal = next(stage for stage in stages if stage["role"] == "normal")
    normal.update(
        requiredFields=["secret"],
        conditions=[{"field": "priority", "op": "gte", "value": 0}],
        effects=[{"kind": "set", "field": "priority", "value": 7}],
    )
    await service.put(
        case.admin_id, BUSINESS, PipelineConfiguration.model_validate(raw), 1
    )


async def owner_rows(harness: IdentityHarness) -> int:
    async with harness.database.engine.connect() as connection:
        return int(
            (await connection.scalar(select(func.count()).select_from(configuration)))
            or 0
        )


async def reproduce_legacy_policy_snapshot(harness: IdentityHarness) -> None:
    async with harness.database.engine.connect() as connection:
        definition = await (await harness.container.get(Registry)).get(
            connection, BUSINESS
        )
    legacy = json.loads(definition.snapshot)
    legacy["fields"]["status"]["config"].pop("pipelinePolicyRevision")
    # Install an actual pre-marker snapshot through the schema owner. Generic
    # publication must continue rejecting downgrades of existing policy markers.
    await apply_test_definitions(harness, [legacy])


def sync_policy(bundle: dict[str, object]) -> None:
    owners = cast("list[dict[str, object]]", bundle["pipelines"])
    entities = cast("list[dict[str, object]]", bundle["entities"])
    for owner in owners:
        config = PipelineConfiguration.model_validate(owner["configuration"])
        definition = next(
            item for item in entities if item["key"] == owner["objectKey"]
        )
        fields = cast("dict[str, dict[str, object]]", definition["fields"])
        cast("dict[str, object]", fields[config.status_field]["config"])[
            "pipelinePolicyRevision"
        ] = policy_revision(config)


async def failed_activation(
    harness: IdentityHarness, bundle: ConfigurationBundle, revision: str, actor: UUID
) -> None:
    original = SchemaApplier.apply_definitions

    async def fail_after_schema(
        self: SchemaApplier,
        connection: AsyncConnection,
        definitions: list[ObjectDefinition],
        *,
        publication: PublicationOptions | None = None,
    ) -> None:
        await original(self, connection, definitions, publication=publication)
        assert await connection.scalar(select(func.count()).select_from(configuration))
        message = "Injected activation failure"
        raise RuntimeError(message)

    repository = await harness.container.get(IConfigurationRepository)

    async def operation() -> dict[str, object]:
        return await repository.activate(bundle, revision, actor, frozenset())

    with (
        patch.object(SchemaApplier, "apply_definitions", fail_after_schema),
        pytest.raises(RuntimeError, match="Injected"),
    ):
        await (await harness.container.get(IUnitOfWork)).execute(operation)


async def lifecycle_object(
    client: httpx.AsyncClient, headers: dict[str, str], operation: str
) -> dict[str, object]:
    exported = (await client.get(ROOT + "/export")).json()
    response = await client.post(
        ROOT + "/lifecycle",
        headers=headers,
        json={
            "objectKey": BUSINESS,
            "kind": "object",
            "key": BUSINESS,
            "operation": operation,
            "expectedRevision": exported["revision"],
        },
    )
    assert response.status_code == HTTPStatus.OK, response.text
    return response.json()


@pytest.mark.parametrize("legacy_marker", [False, True])
def test_managed_catalog_graph_effects_and_ids_transfer_to_clean_database(
    tmp_path: Path,
    *,
    legacy_marker: bool,
) -> None:
    portable: list[dict[str, object]] = []

    async def source(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path / "source"
        harness.settings.configuration_source_root.mkdir()
        case = await setup_access_scenario(client, harness)
        await populated_owner(harness, case)
        if legacy_marker:
            await reproduce_legacy_policy_snapshot(harness)
        metadata = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        record = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": metadata["modelRevision"],
                "values": {"name": "Source-only", "secret": "Ready"},
            },
        )
        assert record.status_code == HTTPStatus.CREATED, record.text
        portable.append((await client.get(ROOT + "/export")).json()["bundle"])

    async def destination(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path / "destination"
        harness.settings.configuration_source_root.mkdir()
        case = await setup_access_scenario(client, harness)
        assert await owner_rows(harness) == 0
        denied = await client.post(
            ROOT + "/plan", headers=case.member_headers, json={"bundle": portable[0]}
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN
        preview = await client.post(
            ROOT + "/plan", headers=case.admin_headers, json={"bundle": portable[0]}
        )
        assert preview.status_code == HTTPStatus.OK, preview.text
        assert preview.json()["plan"]["pipelinesChanged"] is True
        assert await owner_rows(harness) == 0
        before = (await client.get(ROOT + "/export")).json()
        await failed_activation(
            harness,
            ConfigurationBundle.parse(portable[0]),
            before["revision"],
            case.admin_id,
        )
        assert await owner_rows(harness) == 0
        assert (await client.get(ROOT + "/export")).json() == before
        saved = await _publication(client, portable[0], case.admin_headers)
        assert saved.status_code == HTTPStatus.OK, saved.text
        exported = (await client.get(ROOT + "/export")).json()["bundle"]
        assert exported == portable[0]
        assert await owner_rows(harness) == 1
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(select(func.count()).select_from(history)) == 0
            )
        repeated = await _publication(client, portable[0], case.admin_headers)
        assert repeated.status_code == HTTPStatus.OK, repeated.text
        assert repeated.json()["changed"] is False
        actual = await (await harness.container.get(PipelineAdministration)).get(
            case.admin_id, BUSINESS
        )
        assert actual["revision"] == 1
        metadata = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": metadata["modelRevision"],
                "values": {"name": "Destination", "secret": "Ready"},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        record = created.json()
        moved = await client.patch(
            f"/api/records/{BUSINESS}/{record['id']}",
            headers=case.admin_headers,
            json={
                "modelRevision": metadata["modelRevision"],
                "expectedVersion": record["version"],
                "values": {"status": "in_progress"},
            },
        )
        assert moved.status_code == HTTPStatus.OK, moved.text
        assert moved.json()["values"]["priority"] == 7  # noqa: PLR2004 - transferred effect.

    run_http_scenario(source, timeout=60)
    run_http_scenario(destination, timeout=60)


def test_archived_owner_survives_lifecycle_and_clean_transfer(tmp_path: Path) -> None:
    portable: list[dict[str, object]] = []

    async def source(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path / "source"
        harness.settings.configuration_source_root.mkdir()
        case = await setup_access_scenario(client, harness)
        await populated_owner(harness, case)
        before = (await client.get(ROOT + "/export")).json()["bundle"]
        await lifecycle_object(client, case.admin_headers, "archive")
        archived = (await client.get(ROOT + "/export")).json()["bundle"]
        assert archived["pipelines"] == before["pipelines"]
        assert archived["catalogs"] == before["catalogs"]
        portable.append(archived)
        assert (
            await client.get(f"/api/metadata/objects/{BUSINESS}")
        ).status_code == HTTPStatus.FORBIDDEN
        await lifecycle_object(client, case.admin_headers, "restore")
        restored = (await client.get(ROOT + "/export")).json()["bundle"]
        assert restored["pipelines"] == before["pipelines"]
        assert (
            await client.get(f"/api/metadata/objects/{BUSINESS}")
        ).status_code == HTTPStatus.OK

    async def destination(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path / "destination"
        harness.settings.configuration_source_root.mkdir()
        case = await setup_access_scenario(client, harness)
        saved = await _publication(client, portable[0], case.admin_headers)
        assert saved.status_code == HTTPStatus.OK, saved.text
        assert (await client.get(ROOT + "/export")).json()["bundle"] == portable[0]
        assert await owner_rows(harness) == 1
        assert (
            await client.get(f"/api/metadata/objects/{BUSINESS}")
        ).status_code == HTTPStatus.FORBIDDEN
        denied = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={"modelRevision": "0" * 64, "values": {"name": "Archived"}},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        await lifecycle_object(client, case.admin_headers, "restore")
        actual = await (await harness.container.get(PipelineAdministration)).get(
            case.admin_id, BUSINESS
        )
        assert actual["revision"] == 1
        metadata = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": metadata["modelRevision"],
                "values": {"name": "Restored", "secret": "Ready"},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text

    run_http_scenario(source, timeout=60)
    run_http_scenario(destination, timeout=60)


@pytest.mark.parametrize(
    "mutation",
    [
        "omit_owner",
        "omit_catalog",
        "wrong_source",
        "bad_projection",
        "bad_preserved_metadata",
        "missing_workflow",
        "bad_effect",
        "remove_model",
        "rename_binding",
        "missing_policy",
        "strip_policy",
        "unowned_source",
    ],
)
def test_invalid_owner_bundle_does_not_change_current_publication(  # noqa: C901 - one rollback matrix for independent invalid resources.
    tmp_path: Path, mutation: str
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:  # noqa: C901 - each mutation exercises the same publication rollback assertion.
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        await populated_owner(harness, case)
        before = (await client.get(ROOT + "/export")).json()
        bundle = deepcopy(before["bundle"])
        config = bundle["pipelines"][0]["configuration"]
        if mutation == "omit_owner":
            bundle["pipelines"] = []
        elif mutation == "omit_catalog":
            bundle["catalogs"] = []
        elif mutation == "wrong_source":
            next(item for item in bundle["entities"] if item["key"] == BUSINESS)[
                "fields"
            ]["status"]["config"]["optionSource"]["catalogId"] = str(uuid4())
        elif mutation == "bad_projection":
            bundle["catalogs"][0]["items"][0]["label"] = "Forged"
            config["pipelines"][0]["name"] = "Changed simultaneously"
        elif mutation == "bad_preserved_metadata":
            bundle["catalogs"][0]["label"] = "Forged preservation base"
            config["pipelines"][0]["name"] = "Changed simultaneously"
        elif mutation == "missing_workflow":
            config["pipelines"][0]["stages"][0]["workflowIds"] = [str(uuid4())]
        elif mutation == "bad_effect":
            config["pipelines"][0]["stages"][0]["effects"] = [
                {"kind": "set", "field": "status", "value": "new"}
            ]
        elif mutation == "unowned_source":
            bundle["catalogs"][0].pop("owner")
        elif mutation == "remove_model":
            config["pipelines"].pop()
        elif mutation == "rename_binding":
            config["durationField"] = "differentDuration"
        elif mutation == "missing_policy":
            config["pipelines"][0]["name"] = "Missing policy proof"
        sync_policy(bundle)
        if mutation in {"missing_policy", "strip_policy"}:
            next(item for item in bundle["entities"] if item["key"] == BUSINESS)[
                "fields"
            ]["status"]["config"].pop("pipelinePolicyRevision")
        result = await client.post(
            ROOT + "/plan", headers=case.admin_headers, json={"bundle": bundle}
        )
        assert result.status_code in {
            HTTPStatus.UNPROCESSABLE_CONTENT,
            HTTPStatus.NOT_FOUND,
        }, result.text
        assert (await client.get(ROOT + "/export")).json() == before
        assert (
            await (await harness.container.get(PipelineAdministration)).get(
                case.admin_id, BUSINESS
            )
        )["revision"] == 2  # noqa: PLR2004 - activation and configuration.

    run_http_scenario(scenario, timeout=60)


def test_graph_only_save_invalidates_prepared_bundle_and_apply_fault_rolls_back(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        await populated_owner(harness, case)
        before = (await client.get(ROOT + "/export")).json()
        plan = (
            await client.post(
                ROOT + "/plan",
                headers=case.admin_headers,
                json={"bundle": before["bundle"]},
            )
        ).json()
        service = await harness.container.get(PipelineAdministration)
        raw = deepcopy(before["bundle"]["pipelines"][0]["configuration"])
        raw["pipelines"][0]["name"] = "Graph-only edit"
        await service.put(
            case.admin_id, BUSINESS, PipelineConfiguration.model_validate(raw), 2
        )
        conflict = await client.post(
            ROOT + "/publish",
            headers=case.admin_headers,
            json={
                "bundle": before["bundle"],
                "expectedRevision": plan["baseRevision"],
                "expectedSourceDigest": plan["sourceDigest"],
            },
        )
        assert conflict.status_code == HTTPStatus.CONFLICT
        before = (await client.get(ROOT + "/export")).json()
        changed = deepcopy(before["bundle"])
        changed["pipelines"][0]["configuration"]["pipelines"][0]["name"] = (
            "Must roll back"
        )
        sync_policy(changed)
        await failed_activation(
            harness,
            ConfigurationBundle.parse(changed),
            before["revision"],
            case.admin_id,
        )
        assert (await client.get(ROOT + "/export")).json() == before
        assert (await service.get(case.admin_id, BUSINESS))["revision"] == 3  # noqa: PLR2004 - graph-only save.

    run_http_scenario(scenario, timeout=60)
