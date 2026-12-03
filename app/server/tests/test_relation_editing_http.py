"""The complete field snapshot and typed deltas share ordinary API boundaries."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import httpx
import pytest

from mp_crm.bootstrap import create_app
from tests.test_auth_postgres import ORIGIN, login_client
from tests.test_identity_postgres import run_identity_scenario
from tests.test_relation_collection_scaling_postgres import ANCHOR, FIELDS, TARGET, seed

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
SNAPSHOT_SIZE = 51


def test_complete_snapshot_and_delta_are_typed_and_session_fenced() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, SNAPSHOT_SIZE, owner=admin.id)
        await harness.install_runtime()
        app = create_app(harness.settings)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            ) as client,
        ):
            csrf, _ = await login_client(client)
            headers = {"X-CSRF-Token": csrf}
            metadata = await client.get(f"/api/metadata/objects/{ANCHOR}")
            assert metadata.status_code == HTTPStatus.OK, metadata.text
            model = metadata.json()["modelRevision"]
            body = {
                "objectKey": ANCHOR,
                "recordId": str(fixture.anchors[0]),
                "fieldKey": FIELDS[0],
                "expectedVersion": 1,
                "modelRevision": model,
                "policyRevision": metadata.json()["policyRevision"],
            }
            path = "/api/field-values/snapshot"
            denied = await client.post(path, json=body)
            assert denied.status_code == HTTPStatus.FORBIDDEN
            response = await client.post(path, headers=headers, json=body)
            assert response.status_code == HTTPStatus.OK, response.text
            assert response.json()["value"] == [str(item) for item in fixture.targets]
            assert response.json()["atVersion"] == 1
            assert "record" not in response.json()
            invalid = await client.patch(
                f"/api/records/{ANCHOR}/{fixture.anchors[0]}",
                headers=headers,
                json={
                    "modelRevision": model,
                    "expectedVersion": 1,
                    "values": {
                        "unknownField": "Must not bypass validation",
                        "name": "Must not commit",
                        FIELDS[0]: {"add": [], "remove": [str(fixture.targets[0])]},
                    },
                },
            )
            assert invalid.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, invalid.text
            assert invalid.json()["error"]["code"] == "VALIDATION_FAILED"
            for value in (
                [str(item) for item in fixture.targets] + [str(fixture.targets[0])],
                {"add": [str(fixture.targets[0])] * 2, "remove": []},
            ):
                normalized = await client.patch(
                    f"/api/records/{ANCHOR}/{fixture.anchors[0]}",
                    headers=headers,
                    json={
                        "modelRevision": model,
                        "expectedVersion": 1,
                        "values": {FIELDS[0]: value},
                    },
                )
                assert normalized.status_code == HTTPStatus.OK, normalized.text
                assert normalized.json()["version"] == 1
                assert normalized.json()["values"]["name"] == f"{ANCHOR} 0000"
            # Full selection is not constrained by candidate page size.
            candidates = await client.post(
                f"/api/relations/{ANCHOR}/{FIELDS[0]}/candidates",
                headers=headers,
                json={
                    "anchor": {
                        "objectKey": ANCHOR,
                        "recordId": str(fixture.anchors[0]),
                    },
                    "relatedObject": TARGET,
                    "selected": [
                        {"objectKey": TARGET, "recordId": str(item)}
                        for item in fixture.targets
                    ],
                    "query": {"limit": 1, "offset": 0},
                },
            )
            assert candidates.status_code == HTTPStatus.OK, candidates.text
            assert candidates.json()["total"] == 0
            document = await client.get("/api/openapi.json")
            assert document.status_code == HTTPStatus.OK, document.text
            schemas = document.json()["components"]["schemas"]
            field = schemas[f"MpEntity_{ANCHOR}_Patch"]["properties"]["values"][
                "properties"
            ][FIELDS[0]]
            assert field["oneOf"][0]["type"] == "array"
            assert "maxItems" not in field["oneOf"][0]
            assert "uniqueItems" not in field["oneOf"][0]
            assert "uniqueItems" not in field["oneOf"][1]["properties"]["add"]
            assert field["oneOf"][1]["required"] == ["add", "remove"]
            assert path in document.json()["paths"]
            changed = await client.patch(
                f"/api/records/{ANCHOR}/{fixture.anchors[0]}",
                headers=headers,
                json={
                    "modelRevision": model,
                    "expectedVersion": 1,
                    "values": {
                        "name": "Changed with its collection",
                        FIELDS[0]: {"add": [], "remove": [str(fixture.targets[0])] * 2},
                    },
                },
            )
            assert changed.status_code == HTTPStatus.OK, changed.text
            assert changed.json()["values"]["name"] == "Changed with its collection"
            stale = await client.post(path, headers=headers, json=body)
            assert stale.status_code == HTTPStatus.CONFLICT, stale.text
            assert stale.json()["error"]["code"] == "CONFLICT"
            current = await client.post(
                path,
                headers=headers,
                json={**body, "expectedVersion": changed.json()["version"]},
            )
            assert current.status_code == HTTPStatus.OK, current.text
            assert set(cast("list[str]", current.json()["value"])) == {
                str(item) for item in fixture.targets[1:]
            }

    run_identity_scenario(scenario, timeout=60)
