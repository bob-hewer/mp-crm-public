"""Trash retains files/calculations, enforces expiry and preserves archived metadata."""

from __future__ import annotations

from datetime import datetime
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import UUID

import pytest
from sqlalchemy import select

from mp_crm.orm.collaboration.tables import attachments, blob_deletions
from mp_crm.records.reader import RecordReader
from mp_crm.records.storage import identity_table
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_collaboration_http import KEY, definition
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_trash_postgres import (
    OLD_ARCHIVE_DATE,
    cleanup_trash,
    history,
    set_trash_date,
)
from tests.test_relation_collection_scaling_postgres import (
    ANCHOR,
    FIELDS,
    documents,
    seed,
)

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CALCULATED = 14


def test_files_and_calculated_values_survive_restore_then_expire_with_http_410() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        source = definition()
        fields = cast("dict[str, object]", source["fields"])
        fields.update(
            {
                "quantity": {"type": "integer"},
                "doubled": {
                    "type": "integer",
                    "storage": "column",
                    "formula": {"enabled": True, "expression": "quantity * 2"},
                },
            }
        )
        await apply_test_definitions(harness, [source])
        uploaded = await client.post(
            f"/api/collaboration/{KEY}/attachments",
            headers=case.admin_headers,
            json={"fieldKey": "files", "filename": "retained.txt", "content": "YQ=="},
        )
        assert uploaded.status_code == HTTPStatus.OK, uploaded.text
        identity = UUID(uploaded.json()["id"])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            KEY,
            {"name": "Retained", "quantity": 7, "files": [str(identity)]},
            actor_id=case.admin_id,
        )
        assert row.values["doubled"] == CALCULATED
        await writer.delete(KEY, row.id, row.version, actor_id=case.admin_id)
        reader = await harness.container.get(RecordReader)
        trashed = await reader.get(KEY, row.id, include_archived=True)
        public_trash = await client.get(
            f"/api/records/{KEY}/trash/{row.id}", headers=case.admin_headers
        )
        assert public_trash.status_code == HTTPStatus.OK, public_trash.text
        model_revision = public_trash.json()["modelRevision"]
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(attachments.c.id).where(attachments.c.id == identity)
                )
                == identity
            )
            assert await connection.scalar(select(blob_deletions.c.blob_key)) is None
        url = f"/api/records/{KEY}/{row.id}/restore"
        response = await client.post(
            url,
            headers=case.admin_headers,
            json={
                "expectedVersion": trashed.version,
                "modelRevision": model_revision,
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json()["values"]["doubled"] == CALCULATED
        assert response.json()["values"]["files"] == [str(identity)]
        assert datetime.fromisoformat(response.json()["createdAt"]) == row.created_at
        download = await client.get(
            f"/api/collaboration/{KEY}/attachments/{identity}",
            headers=case.admin_headers,
        )
        assert download.status_code == HTTPStatus.OK, download.text
        assert download.json()["content"] == "YQ=="
        await writer.delete(
            KEY, row.id, response.json()["version"], actor_id=case.admin_id
        )
        await set_trash_date(harness, row.id, OLD_ARCHIVE_DATE)
        expired = await reader.get(KEY, row.id, include_archived=True)
        response = await client.post(
            url,
            headers=case.admin_headers,
            json={
                "expectedVersion": expired.version,
                "modelRevision": model_revision,
            },
        )
        assert response.status_code == HTTPStatus.GONE, response.text
        assert response.json()["error"]["humanCode"] == "W405"
        assert (
            await reader.get(KEY, row.id, include_archived=True)
        ).deleted_at == OLD_ARCHIVE_DATE
        assert [item["type"] for item in await history(harness, row.id)].count(
            "record.restore"
        ) == 1
        await cleanup_trash(harness)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(attachments.c.id).where(attachments.c.id == identity)
                )
                is None
            )
            assert (
                await connection.scalar(select(blob_deletions.c.blob_key)) is not None
            )

    run_http_scenario(scenario)


def test_retention_includes_archived_object_and_relation_metadata() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, 3, owner=admin.id)
        record_id = fixture.anchors[0]
        await (await harness.container.get(RecordWriter)).delete(ANCHOR, record_id, 1)
        await set_trash_date(harness, record_id, OLD_ARCHIVE_DATE)
        sources = documents()
        source = next(item for item in sources if item["key"] == ANCHOR)
        source["archived"] = True
        relations = cast("dict[str, dict[str, object]]", source["relations"])
        relations[FIELDS[0]]["archived"] = True
        fields = cast("dict[str, dict[str, object]]", source["fields"])
        fields[FIELDS[0]]["archived"] = True
        await apply_test_definitions(harness, sources)
        await cleanup_trash(harness)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(identity_table.c.id).where(identity_table.c.id == record_id)
                )
                is None
            )
        assert [item["type"] for item in await history(harness, record_id)].count(
            "record.purge"
        ) == 1

    run_identity_scenario(scenario)
