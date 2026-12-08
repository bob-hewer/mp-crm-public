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
from mp_crm.records.repository import RecordRepository
from mp_crm.records.storage import identity_table
from mp_crm.records.writer import RecordWriter
from tests.execution_support import ExpectedRollbackError
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    permission_rules,
    permit_test_user,
    setup_access_scenario,
)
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

    from mp_crm.records.models import ObjectDefinition, RecordResult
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


def test_administrator_purges_one_version_or_entire_object_trash() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness, case, permit_test_user(), permit_test_user("delete")
        )
        await assign_test_role(harness, case)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        active = await writer.create(
            BUSINESS, {"name": "active"}, actor_id=case.admin_id
        )
        archived = [
            await writer.create(BUSINESS, {"name": name}, actor_id=case.admin_id)
            for name in ("selected", "fresh", "expired")
        ]
        for record in archived:
            await writer.delete(
                BUSINESS, record.id, record.version, actor_id=case.admin_id
            )
        await set_trash_date(harness, archived[-1].id, OLD_ARCHIVE_DATE)
        other = await writer.create(KEY, {"name": "other"}, actor_id=case.admin_id)
        await writer.delete(KEY, other.id, other.version, actor_id=case.admin_id)
        base = f"/api/records/{BUSINESS}/trash"
        selected = archived[0]
        trash = await client.get(f"{base}/{selected.id}", headers=case.admin_headers)
        assert trash.status_code == HTTPStatus.OK, trash.text
        revision = {"modelRevision": trash.json()["modelRevision"]}
        one = {**revision, "expectedVersion": trash.json()["version"]}
        purge = f"{base}/{selected.id}/purge"
        for path, body in ((purge, one), (f"{base}/empty", revision)):
            denied = await client.post(path, headers=case.member_headers, json=body)
            assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        stale = await client.post(
            purge,
            headers=case.admin_headers,
            json={**one, "expectedVersion": selected.version},
        )
        assert stale.status_code == HTTPStatus.CONFLICT, stale.text
        stale = await client.post(
            f"{base}/empty",
            headers=case.admin_headers,
            json={"modelRevision": "0" * 64},
        )
        assert stale.status_code == HTTPStatus.CONFLICT, stale.text
        untrashed = await client.post(
            f"{base}/{active.id}/purge",
            headers=case.admin_headers,
            json={**revision, "expectedVersion": active.version},
        )
        assert untrashed.status_code == HTTPStatus.NOT_FOUND, untrashed.text
        result = await client.post(purge, headers=case.admin_headers, json=one)
        assert result.status_code == HTTPStatus.OK, result.text
        assert result.json() == {"purged": 1}
        missing = await client.post(purge, headers=case.admin_headers, json=one)
        assert missing.status_code == HTTPStatus.NOT_FOUND, missing.text
        for expected in (len(archived) - 1, 0):
            result = await client.post(
                f"{base}/empty", headers=case.admin_headers, json=revision
            )
            assert result.status_code == HTTPStatus.OK, result.text
            assert result.json() == {"purged": expected}
        for record in archived:
            events = [
                entry
                for entry in await history(harness, record.id)
                if entry["type"] == "record.purge"
            ]
            assert len(events) == 1
            assert cast("dict[str, object]", events[0]["context"])[
                "actorUserId"
            ] == str(case.admin_id)
        async with harness.database.engine.connect() as connection:
            remaining = set(
                await connection.scalars(
                    select(identity_table.c.id).where(
                        identity_table.c.id.in_(
                            [active.id, other.id, *(record.id for record in archived)]
                        )
                    )
                )
            )
            assert remaining == {active.id, other.id}

    run_http_scenario(scenario)


def test_empty_trash_rolls_back_purges_and_unlinks_together(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        fixture = await seed(harness, 2, 1, 1, owner=case.admin_id)
        writer = await harness.container.get(RecordWriter)
        base = f"/api/records/{ANCHOR}/trash"
        for identity in fixture.anchors:
            await writer.delete(ANCHOR, identity, 1, actor_id=case.admin_id)
        record = await client.get(
            f"{base}/{fixture.anchors[0]}", headers=case.admin_headers
        )
        assert record.status_code == HTTPStatus.OK, record.text
        revision = {"modelRevision": record.json()["modelRevision"]}
        original = RecordRepository.delete
        last = max(fixture.anchors)

        async def fail_last(
            self: RecordRepository, definition: ObjectDefinition, row: RecordResult
        ) -> None:
            if row.id == last:
                raise ExpectedRollbackError
            await original(self, definition, row)

        with monkeypatch.context() as patch:
            patch.setattr(RecordRepository, "delete", fail_last)
            with pytest.raises(ExpectedRollbackError):
                await client.post(
                    f"{base}/empty", headers=case.admin_headers, json=revision
                )
        for identity in fixture.anchors:
            assert (
                await client.get(f"{base}/{identity}", headers=case.admin_headers)
            ).status_code == HTTPStatus.OK
            types = {entry["type"] for entry in await history(harness, identity)}
            assert types.isdisjoint({"record.purge", "relation.unlink"})
        result = await client.post(
            f"{base}/empty", headers=case.admin_headers, json=revision
        )
        assert result.status_code == HTTPStatus.OK, result.text
        assert result.json() == {"purged": len(fixture.anchors)}
        for identity in fixture.anchors:
            events = await history(harness, identity)
            unlinks = [
                cast("dict[str, object]", event["details"])["targetId"]
                for event in events
                if event["type"] == "relation.unlink"
            ]
            assert set(unlinks) == {str(case.admin_id), str(fixture.targets[0])}
            assert [event["type"] for event in events].count("record.purge") == 1

    run_http_scenario(scenario)
