"""Cross-installation identity and ownership of record documents and contributions."""

from __future__ import annotations

import base64
import json
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.core.configuration.backup_archive import (
    decode_archive,
    decode_archive_with_identities,
    encode_archive,
)
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.records.writer import RecordWriter
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_collaboration_http import KEY, definition, text_body

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
API = "/api/admin/backup"
ENTITY = f"entity:{KEY}"
RECORDS = f"records:{KEY}"


def _body(user_id: str, literal: str) -> dict[str, object]:
    return {
        "type": "doc",
        "content": [
            {
                "type": "paragraph",
                "content": [
                    {"type": "mention", "attrs": {"id": user_id, "label": "Owner"}},
                    {
                        "type": "text",
                        "text": literal,
                        "marks": [
                            {
                                "type": "link",
                                "attrs": {"href": f"/records/User/{user_id}"},
                            }
                        ],
                    },
                ],
            }
        ],
    }


async def _check_retained_attachment_owner(
    client: httpx.AsyncClient, headers: dict[str, str], move: dict[str, object]
) -> None:
    # Even with replacement consent, an existing file cannot leave its record
    # and invalidate a retained record field or comment.
    token = f'mp_attachment/["{move["id"]}"]'
    payload_move = {
        "archive": base64.b64encode(
            encode_archive({"collaboration": pack_json({token: move})})
        ).decode(),
        "selection": ["collaboration"],
    }
    choices = await client.post(f"{API}/preview", headers=headers, json=payload_move)
    (choice,) = choices.json()["conflicts"]
    refused = await client.post(
        f"{API}/restore",
        headers=headers,
        json=payload_move | {"replacements": {choice["token"]: choice["revision"]}},
    )
    assert refused.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    issue = refused.json()["error"]["details"]["issues"][0]
    assert (issue["reason"], issue["field"]) == ("ownerChanged", "record_id")


def test_body_references_and_attachment_owners_survive_independent_restore() -> None:  # noqa: PLR0915 - independent source/target scenarios.
    archive = b""
    source_admin = ""
    file_id = ""
    field_file = ""
    source_record = ""
    reply_id = str(uuid4())
    parent_id = str(uuid4())

    async def source(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        nonlocal archive, source_admin, source_record, file_id, field_file
        csrf, admin = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        schema = definition()
        cast("dict[str, object]", schema["fields"])["recordImage"] = {
            "type": "image",
            "config": {"mode": "avatar"},
        }
        response = await client.post(
            f"{API}/restore",
            headers=headers,
            json={
                "archive": base64.b64encode(
                    encode_archive({ENTITY: pack_json(schema)})
                ).decode(),
                "selection": [ENTITY],
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        source_admin = str(admin.id)
        writer = await harness.container.get(RecordWriter)
        body = _body(source_admin, source_admin)
        record = await writer.create(KEY, {"name": "Document", "body": body})
        await writer.create(KEY, {"name": "Other"})
        source_record = str(record.id)
        files: list[str] = []
        for field in (None, "files", "recordImage"):
            upload = await client.post(
                f"/api/collaboration/{KEY}/attachments",
                headers=headers,
                json={
                    "filename": "sample.bin",
                    "recordId": source_record,
                    "fieldKey": field,
                    "content": "YQ==",
                },
            )
            assert upload.status_code == HTTPStatus.OK, upload.text
            files.append(upload.json()["id"])
        file_id, field_file, image = files
        url = f"/api/records/{KEY}/{source_record}"
        current = (await client.get(url, headers=headers)).json()
        update = await client.patch(
            url,
            headers=headers,
            json={
                "expectedVersion": current["version"],
                "modelRevision": current["modelRevision"],
                "values": {
                    "files": [field_file],
                    "recordImage": {
                        "original": image,
                        "variants": dict.fromkeys(("64", "128", "256", "1024"), image),
                        "crop": {"x": 0, "y": 0, "size": 1},
                    },
                },
            },
        )
        assert update.status_code == HTTPStatus.OK, update.text
        for comment in (
            {"id": parent_id, "body": body, "attachments": [file_id]},
            {"id": reply_id, "replyTo": parent_id, "body": text_body("Reply")},
        ):
            response = await client.post(
                f"/api/collaboration/{KEY}/{source_record}/comments",
                headers=headers,
                json=comment,
            )
            assert response.status_code == HTTPStatus.OK, response.text
        exported = await client.post(
            f"{API}/export",
            headers=headers,
            json={"selection": [ENTITY, RECORDS, "collaboration"]},
        )
        assert exported.status_code == HTTPStatus.OK, exported.text
        archive = exported.content

    run_http_scenario(source)

    async def target(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, admin = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        assert str(admin.id) != source_admin
        sections, hints = decode_archive_with_identities(archive)
        payload = {
            "archive": base64.b64encode(archive).decode(),
            "selection": list(sections),
        }
        extras = json.loads(sections["collaboration"])
        rows = json.loads(sections[RECORDS])
        other = next(key for key in rows if key != source_record)
        reply = extras[f'mp_record_comment/["{reply_id}"]']
        reply.update(
            record_id=other,
            attachments=[field_file],
            body=_body(str(uuid4()), "missing"),
        )
        rows[source_record]["values"]["files"] = [file_id]
        rows[source_record]["values"]["recordImage"]["variants"]["64"] = str(uuid4())
        broken = encode_archive(
            sections | {"collaboration": pack_json(extras), RECORDS: pack_json(rows)},
            identity_hints=hints,
        )
        result = await client.post(
            f"{API}/preview",
            headers=headers,
            json=payload | {"archive": base64.b64encode(broken).decode()},
        )
        assert result.status_code == HTTPStatus.OK, result.text
        fields = {i.get("field") for i in result.json()["issues"]}
        assert {"body", "reply_to", "attachments", "files", "recordImage"} <= fields
        normal = await client.post(f"{API}/restore", headers=headers, json=payload)
        assert normal.status_code == HTTPStatus.OK, normal.text
        downloaded = await client.post(
            f"{API}/export", headers=headers, json={"selection": [RECORDS]}
        )
        assert downloaded.status_code == HTTPStatus.OK, downloaded.text
        local = json.loads(decode_archive(downloaded.content)[RECORDS])
        (record,) = [
            key for key, row in local.items() if row["values"]["name"] == "Document"
        ]
        assert record != source_record
        expected = _body(str(admin.id), source_admin)
        result = await client.get(f"/api/records/{KEY}/{record}", headers=headers)
        assert result.json()["values"]["body"] == expected
        history = await client.get(
            f"/api/collaboration/{KEY}/{record}/feed", headers=headers
        )
        assert any(
            event["changes"].get("body", {}).get("after") == expected
            for event in history.json()["items"]
        )
        comments = await client.get(
            f"/api/collaboration/{KEY}/{record}/comments", headers=headers
        )
        by_id = {r["id"]: r for r in comments.json()["items"]}
        assert by_id[parent_id]["body"] == expected
        assert by_id[reply_id]["replyTo"] == parent_id
        for identity in (field_file, file_id):
            file = await client.get(
                f"/api/collaboration/{KEY}/attachments/{identity}", headers=headers
            )
            assert file.json()["content"] == "YQ=="
        # With no selected parent rows, validate the relationship against the
        # destination database just as the normal comment command does.
        local_other = next(key for key in local if key != record)
        new_id = str(uuid4())
        orphan = dict(
            reply,
            id=new_id,
            body=text_body("new"),
            record_id=local_other,
            author_id=str(admin.id),
            reply_to=parent_id,
            attachments=[file_id],
        )
        only_comment = encode_archive(
            {"collaboration": pack_json({f'mp_record_comment/["{new_id}"]': orphan})}
        )
        missing = await client.post(
            f"{API}/preview",
            headers=headers,
            json={
                "archive": base64.b64encode(only_comment).decode(),
                "selection": ["collaboration"],
            },
        )
        assert missing.status_code == HTTPStatus.OK, missing.text
        assert {issue["field"] for issue in missing.json()["issues"]} == {
            "attachments",
            "reply_to",
        }
        move = json.loads(sections["collaboration"])[f'mp_attachment/["{file_id}"]']
        move.update(object_id=KEY, record_id=local_other, author_id=str(admin.id))
        await _check_retained_attachment_owner(client, headers, move)
        repeated = await client.post(f"{API}/preview", headers=headers, json=payload)
        assert repeated.status_code == HTTPStatus.OK, repeated.text
        assert repeated.json()["issues"] == []
        assert (
            next(row for row in repeated.json()["sections"] if row["key"] == RECORDS)[
                "created"
            ]
            == 0
        )

    run_http_scenario(target)
