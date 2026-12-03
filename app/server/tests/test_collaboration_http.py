"""The feed is opt-in, current-ACL filtered, and committed with record mutations."""

from __future__ import annotations

import asyncio
import base64
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from urllib.parse import quote
from uuid import uuid4

import pytest
from sqlalchemy import func, select, update

from mp_crm.core.access.models import Permission
from mp_crm.core.collaboration.attachments import RecordAttachments
from mp_crm.files.i_storage import IBlobStorage, StorageError
from mp_crm.files.storage import BlobStorage
from mp_crm.orm.collaboration.tables import attachments, blob_deletions, feed
from mp_crm.records.lifecycle import TRASH_RETENTION
from mp_crm.records.storage import identity_table, user_notifications
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.blob_cleanup import BlobCleanupWorker
from mp_crm.workers.record_trash_cleanup import RecordTrashCleanupWorker
from tests.replay_support import replay_key
from tests.rich_text_fixture import editor_document
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_record_trash_postgres import drain_trash

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, AsyncIterator

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
KEY = "CollaborationExample"
PAGE_SIZE = 50


def definition(*, enabled: bool = True) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": KEY,
        "titleField": "name",
        "feedEnabled": enabled,
        "fields": {
            "name": {"type": "short_text", "required": True, "showInFeed": True},
            "secret": {"type": "short_text", "showInFeed": True},
            "ignored": {"type": "short_text"},
            "body": {"type": "rich_text", "showInFeed": True},
            "files": {"type": "attachments", "showInFeed": True},
        },
    }


def text_body(text: str) -> dict[str, object]:
    return {
        "type": "doc",
        "content": [{"type": "paragraph", "content": [{"type": "text", "text": text}]}],
    }


def test_feed_selection_acl_filters_pagination_and_opt_out() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            KEY, {"name": "A", "secret": "PRIVATE", "ignored": "untracked"}
        )
        record_url = f"/api/records/{KEY}/{row.id}"
        url = f"/api/collaboration/{KEY}/{row.id}/feed"
        current = (await client.get(record_url, headers=case.admin_headers)).json()
        response = await client.patch(
            record_url,
            headers=case.admin_headers,
            json={
                "expectedVersion": current["version"],
                "modelRevision": current["modelRevision"],
                "values": {
                    "name": "B",
                    "secret": "PRIVATE-2",
                    "ignored": "still untracked",
                },
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        entries = (await client.get(url, headers=case.admin_headers)).json()["items"]
        assert entries[0]["authorId"] == str(case.admin_id)
        assert set(entries[0]["changes"]) == {"name", "secret"}
        assert entries[0]["changes"]["name"]["before"] == "A"
        assert entries[0]["changes"]["name"]["after"] == "B"
        await permission_rules(
            harness,
            case,
            Permission(KEY, "read", "all"),
            Permission(KEY, "read_feed", "all"),
            Permission(KEY, "read", "denied", "secret"),
        )
        await assign_test_role(harness, case)
        visible = await client.get(url, headers=case.member_headers)
        assert visible.status_code == HTTPStatus.OK, visible.text
        assert "PRIVATE" not in visible.text
        assert all(
            set(entry["changes"]) <= {"name", "files", "body"}
            for entry in visible.json()["items"]
        )
        denied_filter = await client.get(
            url, headers=case.member_headers, params={"field": "secret"}
        )
        assert denied_filter.status_code == HTTPStatus.FORBIDDEN
        filtered = await client.get(
            url,
            headers=case.admin_headers,
            params={
                "author_id": str(case.admin_id),
                "field": "name",
                "event_type": "record.update",
                "since": "2000-01-01T00:00:00Z",
            },
        )
        assert len(filtered.json()["items"]) == 1
        assert (
            await client.get(
                url,
                headers=case.admin_headers,
                params={"since": "2099-01-01T00:00:00Z"},
            )
        ).json()["items"] == []
        async with harness.database.engine.begin() as connection:
            original = (
                (
                    await connection.execute(
                        select(feed).where(feed.c.record_id == row.id).limit(1)
                    )
                )
                .mappings()
                .one()
            )
            await connection.execute(
                feed.insert(),
                [
                    {
                        "object_id": original["object_id"],
                        "record_id": row.id,
                        "author_id": case.admin_id,
                        "event_type": "record.update",
                        "changes": original["changes"],
                        "created_at": datetime.now(UTC),
                    }
                    for _ in range(PAGE_SIZE + 1)
                ],
            )
        first = (await client.get(url, headers=case.admin_headers)).json()
        assert len(first["items"]) == PAGE_SIZE
        second = (
            await client.get(
                url, headers=case.admin_headers, params={"cursor": first["nextCursor"]}
            )
        ).json()
        assert second["items"]
        assert second["nextCursor"] is None
        assert not {entry["id"] for entry in first["items"]} & {
            entry["id"] for entry in second["items"]
        }
        await permission_rules(harness, case, Permission(KEY, "read", "all"))
        assert (
            await client.get(url, headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        await apply_test_definitions(harness, [definition(enabled=False)])
        await writer.update(
            KEY,
            row.id,
            (await client.get(record_url, headers=case.admin_headers)).json()[
                "version"
            ],
            {"name": "Disabled"},
        )
        assert (
            await client.get(url, headers=case.admin_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        async with harness.database.engine.connect() as connection:
            assert (
                len(
                    (
                        await connection.execute(
                            select(feed).where(feed.c.record_id == row.id)
                        )
                    ).all()
                )
                == PAGE_SIZE + 3
            )

    run_http_scenario(scenario)


def test_comments_mentions_replies_files_and_cross_record_denial() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(KEY, {"name": "A"})
        other = await writer.create(KEY, {"name": "B"})
        url = f"/api/collaboration/{KEY}/{row.id}"
        uploaded = await client.post(
            f"/api/collaboration/{KEY}/attachments",
            headers=case.admin_headers,
            json={
                "recordId": str(row.id),
                "filename": "document.txt",
                "content": base64.b64encode(b"attachment bytes").decode(),
            },
        )
        assert uploaded.status_code == HTTPStatus.OK, uploaded.text
        file_id = uploaded.json()["id"]
        downloaded = await client.get(
            f"/api/collaboration/{KEY}/attachments/{file_id}",
            headers=case.admin_headers,
        )
        assert base64.b64decode(downloaded.json()["content"]) == b"attachment bytes"
        body = {
            "type": "doc",
            "content": [
                {
                    "type": "paragraph",
                    "content": [
                        {
                            "type": "mention",
                            "attrs": {
                                "id": str(case.member_id),
                                "label": "Member",
                                "mentionSuggestionChar": "@",
                            },
                        },
                        {"type": "text", "text": " hello", "marks": [{"type": "bold"}]},
                    ],
                }
            ],
        }
        payload = {"id": str(uuid4()), "body": body, "attachments": [file_id]}
        post = await client.post(
            url + "/comments", headers=case.admin_headers, json=payload
        )
        assert post.status_code == HTTPStatus.OK, post.text
        repeated = await client.post(
            url + "/comments", headers=case.admin_headers, json=payload
        )
        assert repeated.json() == post.json()
        replied = await client.post(
            url + "/comments",
            headers=case.admin_headers,
            json={
                "id": str(uuid4()),
                "body": text_body("reply"),
                "replyTo": post.json()["id"],
            },
        )
        assert replied.status_code == HTTPStatus.OK, replied.text
        comments = (
            await client.get(url + "/comments", headers=case.admin_headers)
        ).json()["items"]
        assert len(comments) == len([post, replied])
        assert comments[0]["replyTo"] == post.json()["id"]
        forged = await client.post(
            f"/api/collaboration/{KEY}/{other.id}/comments",
            headers=case.admin_headers,
            json={
                "id": str(uuid4()),
                "body": text_body("cross record"),
                "attachments": [file_id],
            },
        )
        assert forged.status_code == HTTPStatus.FORBIDDEN
        unsafe = await client.post(
            url + "/comments",
            headers=case.admin_headers,
            json={
                "id": str(uuid4()),
                "body": {
                    "type": "doc",
                    "content": [
                        {
                            "type": "paragraph",
                            "content": [
                                {
                                    "type": "text",
                                    "text": "x",
                                    "marks": [
                                        {
                                            "type": "link",
                                            "attrs": {"href": "javascript:alert(1)"},
                                        }
                                    ],
                                }
                            ],
                        }
                    ],
                },
            },
        )
        assert unsafe.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        await permission_rules(harness, case, Permission(KEY, "read", "all"))
        await assign_test_role(harness, case)
        assert (
            await client.get(url + "/comments", headers=case.member_headers)
        ).status_code == HTTPStatus.OK
        assert (
            await client.post(
                url + "/comments",
                headers=case.member_headers,
                json={"id": str(uuid4()), "body": text_body("denied")},
            )
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.post(
                f"/api/collaboration/{KEY}/attachments",
                headers=case.member_headers,
                json={"recordId": str(row.id), "filename": "file", "content": "YQ=="},
            )
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_forward_inverse_relation_history() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        definitions = relation_documents()
        for item in definitions:
            item["feedEnabled"] = True
            for field in cast("dict[str, dict[str, object]]", item["fields"]).values():
                field["showInFeed"] = True
        await apply_test_definitions(harness, definitions)
        writer = await harness.container.get(RecordWriter)
        project = await writer.create("CalcProject", {"name": "P"})
        row = await writer.create(
            "CalcItem", {"name": "I", "amount": "0.10", "status": "paid"}
        )
        await set_test_project(harness, case.admin_id, row, project)
        for key, identity, field in [
            ("CalcItem", row.id, "project"),
            ("CalcProject", project.id, "items"),
        ]:
            response = await client.get(
                f"/api/collaboration/{key}/{identity}/feed", headers=case.admin_headers
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert field in response.json()["items"][0]["changes"]
        await permission_rules(
            harness,
            case,
            Permission("CalcItem", "read", "all"),
            Permission("CalcItem", "read_feed", "all"),
        )
        await assign_test_role(harness, case)
        visible = await client.get(
            f"/api/collaboration/CalcItem/{row.id}/feed", headers=case.member_headers
        )
        assert "P" not in str(visible.json()["items"][0]["changes"]["project"]["after"])

    run_http_scenario(scenario)


def test_large_rich_document_round_trip_replay_and_history() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        seed = await writer.create(KEY, {"name": "Seed"})
        initial = (
            await client.get(
                f"/api/records/{KEY}/{seed.id}", headers=case.admin_headers
            )
        ).json()
        body = text_body("document " * 10_000)
        payload = {
            "modelRevision": initial["modelRevision"],
            "values": {"name": "Long document", "body": body},
        }
        headers = {
            **case.admin_headers,
            "Idempotency-Key": replay_key("rich-document-create"),
        }
        created = await client.post(
            f"/api/records/{KEY}", headers=headers, json=payload
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        repeated = await client.post(
            f"/api/records/{KEY}", headers=headers, json=payload
        )
        assert repeated.json() == created.json()
        record = created.json()
        url = f"/api/records/{KEY}/{record['id']}"
        assert (await client.get(url, headers=case.admin_headers)).json()["values"][
            "body"
        ] == body
        changed_body = text_body("changed " * 10_000)
        changed = await client.patch(
            url,
            headers=case.admin_headers,
            json={
                "expectedVersion": record["version"],
                "modelRevision": record["modelRevision"],
                "values": {"body": changed_body},
            },
        )
        assert changed.status_code == HTTPStatus.OK, changed.text
        history = (
            await client.get(
                f"/api/collaboration/{KEY}/{record['id']}/feed",
                headers=case.admin_headers,
            )
        ).json()["items"][0]["changes"]["body"]
        assert history["before"] == body
        assert history["after"] == changed_body

    run_http_scenario(scenario)


def test_actual_editor_blocks_marks_and_links_round_trip_and_feed_history() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        seed = await writer.create(KEY, {"name": "Seed"})
        revision = (
            await client.get(
                f"/api/records/{KEY}/{seed.id}", headers=case.admin_headers
            )
        ).json()["modelRevision"]
        body = editor_document()
        created = await client.post(
            f"/api/records/{KEY}",
            headers=case.admin_headers,
            json={
                "modelRevision": revision,
                "values": {"name": "Real editor document", "body": body},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        row = created.json()
        record_url = f"/api/records/{KEY}/{row['id']}"
        read = await client.get(record_url, headers=case.admin_headers)
        assert read.json()["values"]["body"] == body
        after = editor_document()
        cast("list[object]", after["content"]).append(
            {"type": "paragraph", "content": [{"type": "text", "text": "Updated"}]}
        )
        patched = await client.patch(
            record_url,
            headers=case.admin_headers,
            json={
                "expectedVersion": row["version"],
                "modelRevision": revision,
                "values": {"body": after},
            },
        )
        assert patched.status_code == HTTPStatus.OK, patched.text
        assert (await client.get(record_url, headers=case.admin_headers)).json()[
            "values"
        ]["body"] == after
        history = await client.get(
            f"/api/collaboration/{KEY}/{row['id']}/feed",
            headers=case.admin_headers,
        )
        assert history.status_code == HTTPStatus.OK, history.text
        change = history.json()["items"][0]["changes"]["body"]
        assert change["before"] == body
        assert change["after"] == after
        assert change["beforePresent"] is True
        assert change["afterPresent"] is True
        assert change["fieldType"] == "rich_text"

    run_http_scenario(scenario)


def test_attachment_field_binding_owner_parent_and_current_field_acl() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        seed = await writer.create(KEY, {"name": "Seed"})
        revision = (
            await client.get(
                f"/api/records/{KEY}/{seed.id}", headers=case.admin_headers
            )
        ).json()["modelRevision"]
        uploaded = await client.post(
            f"/api/collaboration/{KEY}/attachments",
            headers=case.admin_headers,
            json={"fieldKey": "files", "filename": "draft.txt", "content": "YQ=="},
        )
        assert uploaded.status_code == HTTPStatus.OK, uploaded.text
        identity = uploaded.json()["id"]
        await permission_rules(
            harness,
            case,
            Permission(KEY, "read", "all"),
            Permission(KEY, "create", "all"),
        )
        await assign_test_role(harness, case)
        payload = {
            "modelRevision": revision,
            "values": {"name": "Bound", "files": [identity]},
        }
        forged = await client.post(
            f"/api/records/{KEY}", headers=case.member_headers, json=payload
        )
        assert forged.status_code == HTTPStatus.FORBIDDEN, forged.text
        created = await client.post(
            f"/api/records/{KEY}", headers=case.admin_headers, json=payload
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        second = await client.post(
            f"/api/records/{KEY}", headers=case.admin_headers, json=payload
        )
        assert second.status_code == HTTPStatus.FORBIDDEN, second.text
        await permission_rules(
            harness,
            case,
            Permission(KEY, "read", "all"),
            Permission(KEY, "read", "denied", "files"),
        )
        file_url = f"/api/collaboration/{KEY}/attachments/{identity}"
        assert (
            await client.get(file_url, headers=case.member_headers)
        ).status_code == (HTTPStatus.FORBIDDEN)
        listed = await client.get(
            f"/api/collaboration/{KEY}/{created.json()['id']}/attachments",
            headers=case.member_headers,
        )
        assert listed.json()["items"] == []
        count_url = f"/api/collaboration/{KEY}/{created.json()['id']}/attachments/count"
        assert (await client.get(count_url, headers=case.admin_headers)).json() == {
            "total": 1
        }
        assert (await client.get(count_url, headers=case.member_headers)).json() == {
            "total": 0
        }
        direct = await client.post(
            f"/api/collaboration/{KEY}/attachments",
            headers=case.admin_headers,
            json={
                "recordId": created.json()["id"],
                "filename": "visible.txt",
                "content": "YQ==",
            },
        )
        assert direct.is_success, direct.text
        assert (await client.get(count_url, headers=case.member_headers)).json() == {
            "total": 1
        }
        assert (await client.get(count_url, headers=case.admin_headers)).json() == {
            "total": 2
        }

        async with harness.database.engine.begin() as connection:
            base = (
                (
                    await connection.execute(
                        select(attachments).where(
                            attachments.c.id == direct.json()["id"]
                        )
                    )
                )
                .mappings()
                .one()
            )
            await connection.execute(
                attachments.insert(),
                [
                    {**dict(base), "id": uuid4(), "blob_key": uuid4().hex}
                    for _ in range(PAGE_SIZE)
                ],
            )
        assert (await client.get(count_url, headers=case.member_headers)).json() == {
            "total": PAGE_SIZE + 1
        }
        assert (await client.get(count_url, headers=case.admin_headers)).json() == {
            "total": PAGE_SIZE + 2
        }

    run_http_scenario(scenario)


@pytest.mark.parametrize("empty", [None, [], ""])
@pytest.mark.parametrize("edit_allowed", [False, True])
def test_attachment_clear_representations_obey_field_edit(
    empty: object, *, edit_allowed: bool
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        seed = await writer.create(KEY, {"name": "Keep"})
        path = f"/api/records/{KEY}/{seed.id}"
        uploaded = await client.post(
            f"/api/collaboration/{KEY}/attachments",
            headers=case.admin_headers,
            json={
                "recordId": str(seed.id),
                "fieldKey": "files",
                "filename": "keep.txt",
                "content": "YQ==",
            },
        )
        assert uploaded.status_code == HTTPStatus.OK, uploaded.text
        identity = uploaded.json()["id"]
        before = (await client.get(path, headers=case.admin_headers)).json()
        attached = await client.patch(
            path,
            headers=case.admin_headers,
            json={
                "expectedVersion": before["version"],
                "modelRevision": before["modelRevision"],
                "values": {"files": [identity]},
            },
        )
        assert attached.status_code == HTTPStatus.OK, attached.text
        before = attached.json()
        await permission_rules(
            harness,
            case,
            Permission(KEY, "read", "all"),
            Permission(KEY, "update", "all"),
            Permission(KEY, "update", "all" if edit_allowed else "denied", "files"),
        )
        await assign_test_role(harness, case)
        response = await client.patch(
            path,
            headers=case.member_headers,
            json={
                "expectedVersion": before["version"],
                "modelRevision": before["modelRevision"],
                "values": {"files": empty, "name": "Changed"},
            },
        )
        saved = (await client.get(path, headers=case.admin_headers)).json()
        if edit_allowed:
            assert response.status_code == HTTPStatus.OK, response.text
            assert saved["values"]["files"] in (None, [])
            assert saved["values"]["name"] == "Changed"
            assert saved["version"] == before["version"] + 1
        else:
            assert response.status_code == HTTPStatus.FORBIDDEN, response.text
            assert saved["values"] == before["values"]
            assert saved["version"] == before["version"]
            assert saved["updatedAt"] == before["updatedAt"]

    run_http_scenario(scenario)


def test_durable_upload_reservation_and_record_deletion_cleanup() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(KEY, {"name": "Cleanup"})
        service = await harness.container.get(RecordAttachments)
        storage = await harness.container.get(IBlobStorage)
        cleanup = await harness.container.get(BlobCleanupWorker)
        prepared = await service.prepare(case.admin_id, KEY, row.id, None, "file", b"x")
        await storage.put(prepared.blob_key, b"x")
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(blob_deletions.c.blob_key).where(
                        blob_deletions.c.blob_key == prepared.blob_key
                    )
                )
                == prepared.blob_key
            )
        await service.persist(case.admin_id, KEY, prepared)
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(blob_deletions.c.blob_key)) is None
        await writer.delete(KEY, row.id, row.version)
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(attachments.c.id)) == prepared.id
            assert await connection.scalar(select(blob_deletions.c.blob_key)) is None
        await cleanup.once()
        assert await storage.get(prepared.backend, prepared.blob_key) == b"x"
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(identity_table)
                .where(identity_table.c.id == row.id)
                .values(
                    deleted_at=datetime.now(UTC)
                    - TRASH_RETENTION
                    - timedelta(seconds=1)
                )
            )
        discovered = await (
            await harness.container.get(RecordTrashCleanupWorker)
        ).once()
        assert discovered.status == "queued"
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(attachments.c.id)) == prepared.id
            assert await connection.scalar(select(blob_deletions.c.blob_key)) is None
        await drain_trash(harness.container)
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(attachments.c.id)) is None
            assert await connection.scalar(select(blob_deletions.c.blob_key)) == (
                prepared.blob_key
            )
        await cleanup.once()
        with pytest.raises(StorageError):
            await storage.get(prepared.backend, prepared.blob_key)
        orphan = await service.prepare(
            case.admin_id, KEY, None, "files", "orphan", b"y"
        )
        await storage.put(orphan.blob_key, b"y")
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(blob_deletions).values(
                    retry_at=datetime.now(UTC) - timedelta(days=1)
                )
            )
        await cleanup.once()
        with pytest.raises(StorageError):
            await storage.get(orphan.backend, orphan.blob_key)
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(blob_deletions.c.blob_key)) is None

    run_http_scenario(scenario)


def test_self_relation_history_captures_both_roles() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        item: dict[str, object] = {
            "formatVersion": 2,
            "key": "FeedTree",
            "titleField": "name",
            "feedEnabled": True,
            "fields": {
                "name": {"type": "short_text"},
                "parent": {"type": "relation", "showInFeed": True},
                "children": {"type": "relation_many", "showInFeed": True},
            },
            "relations": {
                "parent": {
                    "kind": "many_to_one",
                    "sourceField": "parent",
                    "target": "FeedTree",
                    "targetField": "children",
                }
            },
        }
        await apply_test_definitions(harness, [item])
        writer = await harness.container.get(RecordWriter)
        parent = await writer.create("FeedTree", {"name": "Parent"})
        child = await writer.create("FeedTree", {"name": "Child"})
        current = (
            await client.get(
                f"/api/records/FeedTree/{child.id}", headers=case.admin_headers
            )
        ).json()
        linked = await client.post(
            "/api/relations/FeedTree/parent/set",
            headers=case.admin_headers,
            json={
                "anchor": {"objectKey": "FeedTree", "recordId": str(child.id)},
                "expectedVersion": child.version,
                "modelRevision": current["modelRevision"],
                "target": {"objectKey": "FeedTree", "recordId": str(parent.id)},
            },
        )
        assert linked.status_code == HTTPStatus.OK, linked.text
        for identity, field, target in (
            (child.id, "parent", parent.id),
            (parent.id, "children", child.id),
        ):
            history = (
                await client.get(
                    f"/api/collaboration/FeedTree/{identity}/feed",
                    headers=case.admin_headers,
                )
            ).json()["items"][0]["changes"][field]
            assert str(target) in str(history["after"])
            assert history["before"] == ([] if field == "children" else None)

    run_http_scenario(scenario)


def test_concurrent_comment_retry_is_idempotent_and_conflicting_body_is_rejected() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(KEY, {"name": "Concurrent"})
        url = f"/api/collaboration/{KEY}/{row.id}/comments"
        identity = str(uuid4())
        payload = {"id": identity, "body": text_body("Same message")}
        responses = await asyncio.gather(
            *(
                client.post(url, headers=case.admin_headers, json=payload)
                for _ in range(2)
            )
        )
        assert all(response.status_code == HTTPStatus.OK for response in responses)
        assert responses[0].json() == responses[1].json()
        conflict_id = str(uuid4())
        conflicts = await asyncio.gather(
            *(
                client.post(
                    url,
                    headers=case.admin_headers,
                    json={"id": conflict_id, "body": text_body(body)},
                )
                for body in ("First body", "Second body")
            )
        )
        assert sorted(response.status_code for response in conflicts) == [
            HTTPStatus.OK,
            HTTPStatus.CONFLICT,
        ]
        assert {
            item["id"]
            for item in (await client.get(url, headers=case.admin_headers)).json()[
                "items"
            ]
        } == {identity, conflict_id}

    run_http_scenario(scenario)


def test_large_paired_documents_commit_complete_before_after_history() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        item = definition()
        cast("dict[str, object]", item["fields"])["secondBody"] = {
            "type": "rich_text",
            "showInFeed": True,
        }
        await apply_test_definitions(harness, [item])
        writer = await harness.container.get(RecordWriter)
        before = text_body("a" * 900_000)
        after = text_body("b" * 900_000)
        row = await writer.create(
            KEY, {"name": "Large", "body": before, "secondBody": before}
        )
        changed = await writer.update(
            KEY, row.id, row.version, {"body": after, "secondBody": after}
        )
        assert changed.values["body"] == after
        history = (
            await client.get(
                f"/api/collaboration/{KEY}/{row.id}/feed", headers=case.admin_headers
            )
        ).json()["items"][0]["changes"]
        for field in ("body", "secondBody"):
            assert history[field]["before"] == before
            assert history[field]["after"] == after

    run_http_scenario(scenario)


def test_upload_transport_accepts_large_files_and_enforces_configured_size() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(KEY, {"name": "Upload bounds"})
        url = f"/api/collaboration/{KEY}/attachments"
        content = b"x" * 100_000
        response = await client.post(
            url,
            headers=case.admin_headers,
            json={
                "recordId": str(row.id),
                "filename": "large.bin",
                "content": base64.b64encode(content).decode(),
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        file_id = response.json()["id"]
        downloaded = await client.get(f"{url}/{file_id}", headers=case.admin_headers)
        assert base64.b64decode(downloaded.json()["content"]) == content
        oversized = await client.post(
            url,
            headers=case.admin_headers,
            json={
                "recordId": str(row.id),
                "filename": "too-large.bin",
                "content": base64.b64encode(
                    b"x" * (harness.settings.file_max_bytes + 1)
                ).decode(),
            },
        )
        assert oversized.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, oversized.text

    run_http_scenario(scenario)


def test_raw_upload_authenticates_before_body_and_preserves_binary() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(KEY, {"name": "Stream"})
        url = f"/api/collaboration/{KEY}/attachments/upload"
        parameters = {"recordId": str(row.id), "filename": "Поток.bin"}
        consumed = False

        async def body() -> AsyncGenerator[bytes]:
            nonlocal consumed
            consumed = True
            for _ in range(4):
                yield b"\x00\xff" * 65536

        denied = await client.post(
            url, params=parameters, headers=case.member_headers, content=body()
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        assert not consumed
        uploaded = await client.post(
            url, params=parameters, headers=case.admin_headers, content=body()
        )
        assert uploaded.status_code == HTTPStatus.OK, uploaded.text
        assert consumed
        downloaded = await client.get(
            f"/api/collaboration/{KEY}/attachments/{uploaded.json()['id']}/download",
            headers=case.admin_headers,
        )
        assert downloaded.status_code == HTTPStatus.OK, downloaded.text
        assert downloaded.content == b"\x00\xff" * 65536 * 4

        async def oversized() -> AsyncGenerator[bytes]:
            for _ in range(harness.settings.file_max_bytes // 65536 + 1):
                yield b"x" * 65536

        rejected = await client.post(
            url, params=parameters, headers=case.admin_headers, content=oversized()
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, rejected.text

    run_http_scenario(scenario)


def test_raw_upload_storage_failure_retains_cleanup_reservation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        row = await (await harness.container.get(RecordWriter)).create(
            KEY, {"name": "Failed stream"}
        )
        original = BlobStorage.put_stream

        async def failed(
            storage: BlobStorage,
            key: str,
            chunks: AsyncIterator[bytes],
            size: int,
            checksum: str,
        ) -> None:
            await original(storage, key, chunks, size, checksum)
            raise StorageError

        monkeypatch.setattr(BlobStorage, "put_stream", failed)
        response = await client.post(
            f"/api/collaboration/{KEY}/attachments/upload",
            params={"recordId": str(row.id), "filename": "failed.bin"},
            headers=case.admin_headers,
            content=b"private bytes",
        )
        assert response.status_code == HTTPStatus.SERVICE_UNAVAILABLE, response.text
        async with harness.database.engine.begin() as connection:
            assert await connection.scalar(select(attachments.c.id)) is None
            blob = (await connection.execute(select(blob_deletions))).mappings().one()
            await connection.execute(
                update(blob_deletions).values(
                    retry_at=datetime.now(UTC) - timedelta(seconds=1)
                )
            )
        await (await harness.container.get(BlobCleanupWorker)).once()
        storage = await harness.container.get(IBlobStorage)
        with pytest.raises(StorageError):
            await storage.get(str(blob["backend"]), str(blob["blob_key"]))

    run_http_scenario(scenario)


def test_binary_download_uses_safe_utf8_disposition_and_current_record_acl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(KEY, {"name": "Binary"})
        filename = "Отчёт 'июнь'.pdf"
        content = b"\x00\xff\r\nattachment bytes"
        uploaded = await client.post(
            f"/api/collaboration/{KEY}/attachments",
            headers=case.admin_headers,
            json={
                "recordId": str(row.id),
                "filename": filename,
                "content": base64.b64encode(content).decode(),
            },
        )
        assert uploaded.status_code == HTTPStatus.OK, uploaded.text
        url = f"/api/collaboration/{KEY}/attachments/{uploaded.json()['id']}/download"
        downloaded = await client.get(url, headers=case.admin_headers)
        assert downloaded.status_code == HTTPStatus.OK, downloaded.text
        assert downloaded.content == content
        assert downloaded.headers["content-type"] == "application/octet-stream"
        assert downloaded.headers["content-disposition"] == (
            "attachment; filename*=UTF-8''" + quote(filename, safe="")
        )
        assert downloaded.headers["cache-control"] == "no-store"
        assert downloaded.headers["x-content-type-options"] == "nosniff"
        await permission_rules(harness, case, Permission(KEY, "read", "all"))
        await assign_test_role(harness, case)
        readable = await client.get(url, headers=case.member_headers)
        assert readable.status_code == HTTPStatus.OK
        assert readable.content == content
        original_stream = BlobStorage.stream

        async def revoked_stream(
            storage: BlobStorage, backend: str, key: str
        ) -> AsyncGenerator[bytes]:
            async for chunk in original_stream(storage, backend, key):
                yield chunk
            # Revocation happens while external blob IO is outside the session
            # transaction; the response must fail the final access check.
            await permission_rules(harness, case, Permission(KEY, "read", "denied"))

        monkeypatch.setattr(BlobStorage, "stream", revoked_stream)
        denied = await client.get(url, headers=case.member_headers)
        assert denied.status_code == HTTPStatus.FORBIDDEN
        assert "content-disposition" not in denied.headers
        assert content not in denied.content

    run_http_scenario(scenario)


def test_favorite_debounces_feed_and_rechecks_rights_before_showing_notification() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [definition()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(KEY, {"name": "Original"})
        await permission_rules(
            harness,
            case,
            Permission(KEY, "read", "all"),
            Permission(KEY, "read_feed", "all"),
            Permission(KEY, "read", "denied", "secret"),
        )
        await assign_test_role(harness, case)
        favorite = f"/api/notifications/favorites/{KEY}/{row.id}"
        for headers in [case.admin_headers, case.member_headers]:
            assert (
                await client.put(favorite, headers=headers, json={"enabled": True})
            ).json() == {"enabled": True}
        path = f"/api/records/{KEY}/{row.id}"
        current = (await client.get(path, headers=case.admin_headers)).json()
        for values in [{"name": "Changed"}, {"secret": "No disclosure"}]:
            result = await client.patch(
                path,
                headers=case.admin_headers,
                json={
                    "expectedVersion": current["version"],
                    "modelRevision": current["modelRevision"],
                    "values": values,
                },
            )
            assert result.status_code == HTTPStatus.OK, result.text
            current = result.json()

        async def notices(headers: dict[str, str]) -> list[dict[str, object]]:
            result = await client.get("/api/notifications", headers=headers)
            assert result.status_code == HTTPStatus.OK, result.text
            return result.json()["items"]

        assert await notices(case.member_headers) == []
        before_delivery = await client.post(
            "/api/notifications/read-all", headers=case.member_headers
        )
        assert before_delivery.status_code == HTTPStatus.NO_CONTENT
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(user_notifications)
                .where(user_notifications.c.recipient == case.member_id)
                .values(created_at=func.clock_timestamp())
            )
        assert await notices(case.admin_headers) == []
        [entry] = await notices(case.member_headers)
        assert entry["read"] is False
        assert entry["categories"] == ["favorites"]
        assert (
            await client.get("/api/notifications", headers=case.member_headers)
        ).json()["unreadCount"] == 1
        assert entry["payload"] == {
            "objectKey": KEY,
            "recordId": str(row.id),
            "fields": ["name"],
        }
        result = await client.post(
            "/api/notifications/read-all", headers=case.member_headers
        )
        assert result.status_code == HTTPStatus.NO_CONTENT
        assert (await notices(case.member_headers))[0]["read"] is True
        await permission_rules(harness, case, Permission(KEY, "read", "all"))
        assert await notices(case.member_headers) == []

    run_http_scenario(scenario)
