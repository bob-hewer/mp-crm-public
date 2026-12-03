"""Image binding and archival preserve file authorization."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_record_image import image_definition

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_image_upload_binding_archive_restore_and_foreign_parent_rejection() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [image_definition()])
        writer = await harness.container.get(RecordWriter)
        first = await writer.create("ImageExample", {"name": "First"})
        second = await writer.create("ImageExample", {"name": "Second"})
        files: list[str] = []
        for size in (0, 64, 128, 256, 1024):
            response = await client.post(
                "/api/collaboration/ImageExample/attachments",
                headers=case.admin_headers,
                json={
                    "recordId": str(first.id),
                    "fieldKey": "recordImage",
                    "filename": f"image-{size}.png",
                    "content": "YQ==",
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text
            files.append(response.json()["id"])
        value = {
            "original": files[0],
            "crop": {"x": 0, "y": 0, "size": 1},
            "variants": dict(zip(("64", "128", "256", "1024"), files[1:], strict=True)),
        }
        for row, expected in ((first, HTTPStatus.OK), (second, HTTPStatus.FORBIDDEN)):
            url = f"/api/records/ImageExample/{row.id}"
            current = (await client.get(url, headers=case.admin_headers)).json()
            response = await client.patch(
                url,
                headers=case.admin_headers,
                json={
                    "expectedVersion": current["version"],
                    "modelRevision": current["modelRevision"],
                    "values": {"recordImage": value},
                },
            )
            assert response.status_code == expected, response.text
        await apply_test_definitions(harness, [image_definition("none")])
        url = f"/api/records/ImageExample/{first.id}"
        assert (
            "recordImage"
            not in (await client.get(url, headers=case.admin_headers)).json()["values"]
        )
        await apply_test_definitions(harness, [image_definition("cover")])
        assert (await client.get(url, headers=case.admin_headers)).json()["values"][
            "recordImage"
        ] == value
        file_url = f"/api/collaboration/ImageExample/attachments/{files[1]}"
        assert (await client.get(file_url, headers=case.admin_headers)).json()[
            "content"
        ] == "YQ=="
        assert (
            await client.get(file_url, headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_user_avatar_uses_iam_update_without_opening_generic_user_writes() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        files: list[str] = []
        for size in (0, 64, 128, 256, 1024):
            payload = {
                "recordId": str(case.admin_id),
                "fieldKey": "recordImage",
                "filename": f"avatar-{size}.png",
                "content": "YQ==",
            }
            denied = await client.post(
                "/api/collaboration/User/attachments",
                headers=case.member_headers,
                json=payload,
            )
            assert denied.status_code == HTTPStatus.FORBIDDEN
            response = await client.post(
                "/api/collaboration/User/attachments",
                headers=case.admin_headers,
                json=payload,
            )
            assert response.status_code == HTTPStatus.OK, response.text
            files.append(response.json()["id"])
        value = {
            "original": files[0],
            "crop": {"x": 0, "y": 0, "size": 1},
            "variants": dict(zip(("64", "128", "256", "1024"), files[1:], strict=True)),
        }
        url = f"/api/iam/users/{case.admin_id}"
        current = (await client.get(url, headers=case.admin_headers)).json()
        response = await client.patch(
            url,
            headers=case.admin_headers,
            json={
                "expectedVersion": current["version"],
                "values": {"recordImage": value},
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json()["values"]["recordImage"] == value
        file_url = f"/api/collaboration/User/attachments/{files[1]}"
        assert (await client.get(file_url, headers=case.admin_headers)).json()[
            "content"
        ] == "YQ=="
        assert (
            await client.get(file_url, headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.get(
                f"/api/records/User/{case.admin_id}", headers=case.admin_headers
            )
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
