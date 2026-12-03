"""Publication, record preservation and ownership on isolated PostgreSQL schemas."""

from __future__ import annotations

import json
from copy import deepcopy
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.records.registry import Registry
from tests.test_access_postgres import BUSINESS, setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_configuration_http import (  # Reuse the canonical HTTP fixture.
    ROOT,
    _publication,  # pyright: ignore[reportPrivateUsage]
)
from tests.test_option_catalogs import CATALOG_ID, catalog_document

if TYPE_CHECKING:
    from pathlib import Path

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_standalone_catalogs_and_field_references_transfer_to_a_fresh_database(
    tmp_path: Path,
) -> None:
    portable: list[dict[str, object]] = []

    async def export_source(
        client: httpx.AsyncClient, harness: IdentityHarness
    ) -> None:
        harness.settings.configuration_source_root = tmp_path / "source"
        harness.settings.configuration_source_root.mkdir()
        case = await setup_access_scenario(client, harness)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        bundle["catalogs"] = [catalog_document()]
        definition = next(
            item for item in bundle["entities"] if item["key"] == BUSINESS
        )
        definition["fields"]["status"] = {
            "type": "enum",
            "config": {"optionSource": {"kind": "catalog", "catalogId": CATALOG_ID}},
        }
        response = await _publication(client, bundle, case.admin_headers)
        assert response.status_code == HTTPStatus.OK, response.text
        portable.append((await client.get(ROOT + "/export")).json()["bundle"])

    async def import_destination(
        client: httpx.AsyncClient, harness: IdentityHarness
    ) -> None:
        harness.settings.configuration_source_root = tmp_path / "destination"
        harness.settings.configuration_source_root.mkdir()
        case = await setup_access_scenario(client, harness)
        assert (await client.get(ROOT + "/export")).json()["bundle"]["catalogs"] == []
        response = await _publication(client, portable[0], case.admin_headers)
        assert response.status_code == HTTPStatus.OK, response.text
        exported = (await client.get(ROOT + "/export")).json()["bundle"]
        assert exported == portable[0]
        assert exported["catalogs"][0]["id"] == CATALOG_ID
        metadata = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        status = next(field for field in metadata["fields"] if field["key"] == "status")
        assert status["config"]["optionSource"] == {
            "kind": "catalog",
            "catalogId": CATALOG_ID,
        }
        assert [item["key"] for item in status["config"]["options"]] == ["new", "old"]

    run_http_scenario(export_source, timeout=60)
    run_http_scenario(import_destination, timeout=60)


def test_adding_catalog_key_updates_native_checks_for_all_consumer_fields(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        bundle["catalogs"] = [catalog_document()]
        definition = next(
            item for item in bundle["entities"] if item["key"] == BUSINESS
        )
        for key, kind in (("status", "enum"), ("statuses", "multi_enum")):
            definition["fields"][key] = {
                "type": kind,
                "config": {
                    "optionSource": {"kind": "catalog", "catalogId": CATALOG_ID}
                },
            }
        assert (
            await _publication(client, bundle, case.admin_headers)
        ).status_code == HTTPStatus.OK
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        bundle["catalogs"][0]["items"].append(
            {"id": str(uuid4()), "key": "added", "label": "Added", "order": 2}
        )
        saved = await _publication(client, bundle, case.admin_headers)
        assert saved.status_code == HTTPStatus.OK, saved.text
        metadata = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": metadata["modelRevision"],
                "values": {
                    "name": "Added key",
                    "status": "added",
                    "statuses": ["added"],
                },
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        assert created.json()["values"]["status"] == "added"
        assert created.json()["values"]["statuses"] == ["added"]

    run_http_scenario(scenario, timeout=60)


def test_catalog_publication_refreshes_metadata_and_preserves_historical_values(  # noqa: PLR0915 - one publication/history/default roundtrip.
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:  # noqa: PLR0915 - asserts each boundary of the same roundtrip.
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        exported = (await client.get(ROOT + "/export")).json()
        bundle = exported["bundle"]
        bundle["catalogs"] = [catalog_document()]
        definition = next(
            item for item in bundle["entities"] if item["key"] == BUSINESS
        )
        source = {"kind": "catalog", "catalogId": CATALOG_ID}
        definition["fields"]["status"] = {
            "type": "enum",
            "defaultValue": "new",
            "config": {"optionSource": source},
        }
        definition["fields"]["statuses"] = {
            "type": "multi_enum",
            "config": {"optionSource": source},
        }
        saved = await _publication(client, bundle, case.admin_headers)
        assert saved.status_code == HTTPStatus.OK, saved.text
        metadata = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        status = next(field for field in metadata["fields"] if field["key"] == "status")
        assert [option["key"] for option in status["config"]["options"]] == [
            "new",
            "old",
        ]
        assert status["config"]["options"][1]["active"] is False
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": metadata["modelRevision"],
                "values": {"name": "Keep keys", "status": "new", "statuses": ["new"]},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        record = created.json()
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            before = await registry.publication_stamp(connection)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        item = bundle["catalogs"][0]["items"][0]
        item.update(
            label="Renamed",
            active=False,
            color="#112233",
            icon="check",
            description="Historical",
        )
        saved = await _publication(client, bundle, case.admin_headers)
        assert saved.status_code == HTTPStatus.OK, saved.text
        async with harness.database.engine.connect() as connection:
            after = await registry.publication_stamp(connection)
        assert before is not None
        assert after is not None
        assert before.source_revision != after.source_revision
        assert before.identity_revision == after.identity_revision
        updated = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        assert updated["modelRevision"] != metadata["modelRevision"]
        for key in ("status", "statuses"):
            options = next(field for field in updated["fields"] if field["key"] == key)[
                "config"
            ]["options"]
            assert options[0]["key"] == "new"
            assert options[0]["label"] == "Renamed"
            assert options[0]["active"] is False
        stored = await client.get(f"/api/records/{BUSINESS}/{record['id']}")
        assert stored.status_code == HTTPStatus.OK, stored.text
        assert stored.json()["values"]["status"] == "new"
        assert stored.json()["values"]["statuses"] == ["new"]
        roundtrip = (await client.get(ROOT + "/export")).json()
        for catalog in roundtrip["bundle"]["catalogs"]:
            path = tmp_path / "metadata/catalogs" / f"{catalog['key']}.json"
            assert json.loads(path.read_bytes()) == catalog
        assert roundtrip["bundle"]["formatVersion"] == 4  # noqa: PLR2004 - source contract.
        assert (
            await _publication(client, roundtrip["bundle"], case.admin_headers)
        ).status_code == HTTPStatus.OK
        invalid_default = deepcopy(roundtrip["bundle"])
        definition = next(
            item for item in invalid_default["entities"] if item["key"] == BUSINESS
        )
        definition["fields"]["status"]["defaultValue"] = "old"
        rejected = await client.post(
            ROOT + "/plan", headers=case.admin_headers, json={"bundle": invalid_default}
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, rejected.text
        assert "new default" in rejected.text
        assert (await client.get(ROOT + "/export")).json() == roundtrip
        assert (
            await client.post(
                ROOT + "/plan", headers=case.member_headers, json={"bundle": bundle}
            )
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario, timeout=60)


def test_source_switch_rejects_unknown_existing_scalar_and_array_values_atomically(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        definition = next(
            item for item in bundle["entities"] if item["key"] == BUSINESS
        )
        for key, kind in (("status", "enum"), ("statuses", "multi_enum")):
            definition["fields"][key] = {
                "type": kind,
                "config": {"options": ["new", "old"]},
            }
        saved = await _publication(client, bundle, case.admin_headers)
        assert saved.status_code == HTTPStatus.OK, saved.text
        metadata = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        record = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": metadata["modelRevision"],
                "values": {"name": "Old", "status": "old", "statuses": ["old"]},
            },
        )
        assert record.status_code == HTTPStatus.CREATED, record.text
        exported = (await client.get(ROOT + "/export")).json()
        for field in ("status", "statuses"):
            candidate = deepcopy(exported["bundle"])
            catalog = catalog_document()
            catalog["items"] = []
            candidate["catalogs"] = [catalog]
            definition = next(
                item for item in candidate["entities"] if item["key"] == BUSINESS
            )
            definition["fields"][field]["config"] = {
                "optionSource": {"kind": "catalog", "catalogId": CATALOG_ID}
            }
            rejected = await client.post(
                ROOT + "/plan", headers=case.admin_headers, json={"bundle": candidate}
            )
            assert rejected.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, (
                rejected.text
            )
            assert "existing record values" in rejected.text
            assert (await client.get(ROOT + "/export")).json() == exported
        candidate = deepcopy(exported["bundle"])
        candidate["catalogs"] = [catalog_document()]
        definition = next(
            item for item in candidate["entities"] if item["key"] == BUSINESS
        )
        for key in ("status", "statuses"):
            definition["fields"][key]["config"] = {
                "optionSource": {"kind": "catalog", "catalogId": CATALOG_ID}
            }
        saved = await _publication(client, candidate, case.admin_headers)
        assert saved.status_code == HTTPStatus.OK, saved.text

    run_http_scenario(scenario, timeout=60)


def test_catalog_identity_deletion_and_dangling_managed_owner_are_rejected(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        bundle["catalogs"] = [catalog_document()]
        assert (
            await _publication(client, bundle, case.admin_headers)
        ).status_code == HTTPStatus.OK
        exported = (await client.get(ROOT + "/export")).json()
        for change in ("delete", "rename", "item_key", "item_id", "owner"):
            candidate = deepcopy(exported["bundle"])
            catalog = candidate["catalogs"][0]
            if change == "delete":
                candidate["catalogs"] = []
            elif change == "rename":
                catalog["key"] = "renamed"
            elif change == "item_key":
                catalog["items"][0]["key"] = "renamed"
            elif change == "item_id":
                catalog["items"][0]["id"] = str(uuid4())
            else:
                catalog["owner"] = {
                    "kind": "pipeline",
                    "objectKey": BUSINESS,
                    "statusField": "status",
                }
            rejected = await client.post(
                ROOT + "/plan", headers=case.admin_headers, json={"bundle": candidate}
            )
            assert rejected.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, (
                rejected.text
            )
            assert (await client.get(ROOT + "/export")).json() == exported
        candidate = deepcopy(exported["bundle"])
        candidate["catalogs"].append(
            catalog_document()
            | {
                "id": str(uuid4()),
                "key": "pipeline_status",
                "items": [],
                "owner": {
                    "kind": "pipeline",
                    "objectKey": BUSINESS,
                    "statusField": "status",
                },
            }
        )
        rejected = await client.post(
            ROOT + "/plan", headers=case.admin_headers, json={"bundle": candidate}
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, rejected.text
        assert (await client.get(ROOT + "/export")).json() == exported

    run_http_scenario(scenario, timeout=60)
