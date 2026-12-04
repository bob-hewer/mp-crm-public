"""Cross-installation identity and ownership of record documents and contributions."""

from __future__ import annotations

import base64
import json
from http import HTTPStatus
from pathlib import Path
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.bootstrap.backup_feed_cli import main as convert_feed
from mp_crm.core.configuration.backup_archive import (
    decode_archive,
    decode_archive_with_identities,
    encode_archive,
)
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.records.registry import Registry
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

    run_http_scenario(source, fresh_install=True)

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

    run_http_scenario(target, fresh_install=True)


CONTACT_FEED_FIELD = "transferNote"


async def _install_feed_field(
    client: httpx.AsyncClient, headers: dict[str, str], entity: str
) -> None:
    exported = await client.post(
        f"{API}/export", headers=headers, json={"selection": [entity]}
    )
    assert exported.status_code == HTTPStatus.OK, exported.text
    schema = json.loads(decode_archive(exported.content)[entity])
    schema["feedEnabled"] = True
    schema["fields"][CONTACT_FEED_FIELD] = {"type": "short_text", "showInFeed": True}
    payload = {
        "archive": base64.b64encode(
            encode_archive({entity: pack_json(schema)})
        ).decode(),
        "selection": [entity],
    }
    preview = await client.post(f"{API}/preview", headers=headers, json=payload)
    assert preview.status_code == HTTPStatus.OK, preview.text
    (choice,) = preview.json()["conflicts"]
    restored = await client.post(
        f"{API}/restore",
        headers=headers,
        json=payload | {"replacements": {choice["token"]: choice["revision"]}},
    )
    assert restored.status_code == HTTPStatus.OK, restored.text


async def _convert_legacy_feed(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    tmp_path: Path,
    accepted: dict[str, object],
    source_field: str,
) -> dict[str, object]:
    field = CONTACT_FEED_FIELD
    sections, hints = decode_archive_with_identities(
        base64.b64decode(str(accepted["archive"]))
    )
    collaboration = json.loads(sections["collaboration"])
    for token, row in collaboration.items():
        if token.startswith("mp_record_feed/") and field in row["changes"]:
            row["changes"][field]["fieldId"] = source_field
    sections["collaboration"] = pack_json(collaboration)
    legacy = encode_archive(sections, identity_hints=hints)
    unresolved = accepted | {"archive": base64.b64encode(legacy).decode()}
    preview = await client.post(f"{API}/preview", headers=headers, json=unresolved)
    assert preview.status_code == HTTPStatus.OK, preview.text
    (issue,) = preview.json()["issues"]
    assert (issue["reason"], issue["field"], issue["reference"]) == (
        "missingSourceFieldIdentity",
        f"changes.{field}.fieldId",
        source_field,
    )
    failed = await client.post(f"{API}/restore", headers=headers, json=unresolved)
    assert failed.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    source, registry, output = (
        tmp_path / name for name in ("source.zip", "fields.json", "converted.zip")
    )
    source.write_bytes(legacy)
    convert_feed([str(source), str(registry), str(output)])
    converted = accepted | {"archive": base64.b64encode(output.read_bytes()).decode()}
    preview = await client.post(f"{API}/preview", headers=headers, json=converted)
    assert preview.status_code == HTTPStatus.OK, preview.text
    assert preview.json()["issues"] == []
    return converted


@pytest.mark.parametrize("legacy", [False, True], ids=["qualified", "source-uuid"])
def test_replaced_contact_schema_restores_feed_field(  # noqa: PLR0915 - independent source/target scenarios.
    tmp_path: Path, *, legacy: bool
) -> None:
    entity, records = "entity:Contact", "records:Contact"
    field = CONTACT_FEED_FIELD
    selection = [entity, records, "collaboration"]
    archive = b""
    source_record = ""
    source_field = ""

    async def source(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        nonlocal archive, source_field, source_record
        csrf, _ = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        await _install_feed_field(client, headers, entity)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as conn:
            source_field = str((await registry.get(conn, "Contact")).field(field).id)
            if legacy:
                script = (
                    Path(__file__).parents[1]
                    / "scripts"
                    / "export_backup_feed_fields.sql"
                )
                snapshot = (await conn.exec_driver_sql(script.read_text())).scalar_one()
                assert snapshot[source_field] == f"Contact.{field}"
                (tmp_path / "fields.json").write_bytes(pack_json(snapshot))
        writer = await harness.container.get(RecordWriter)
        record = await writer.create(
            "Contact", {"name": "Synthetic", field: "First note"}
        )
        source_record = str(record.id)
        exported = await client.post(
            f"{API}/export", headers=headers, json={"selection": selection}
        )
        assert exported.status_code == HTTPStatus.OK, exported.text
        archive = exported.content
        contributions = json.loads(decode_archive(archive)["collaboration"])
        (change,) = [
            row["changes"][field]
            for token, row in contributions.items()
            if token.startswith("mp_record_feed/") and field in row["changes"]
        ]
        assert change["fieldId"] == f"Contact.{field}"

    run_http_scenario(source)

    async def target(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as conn:
            base = await registry.get(conn, "Contact")
            assert field not in {f.key for f in base.fields}
        payload = {
            "archive": base64.b64encode(archive).decode(),
            "selection": selection,
        }
        preview = await client.post(f"{API}/preview", headers=headers, json=payload)
        assert preview.status_code == HTTPStatus.OK, preview.text
        (choice,) = [
            row for row in preview.json()["conflicts"] if row["section"] == entity
        ]
        accepted: dict[str, object] = {
            **payload,
            "replacements": {choice["token"]: choice["revision"]},
        }
        prepared = await client.post(f"{API}/preview", headers=headers, json=accepted)
        assert prepared.status_code == HTTPStatus.OK, prepared.text
        assert prepared.json()["issues"] == []
        if legacy:
            accepted = await _convert_legacy_feed(
                client, headers, tmp_path, accepted, source_field
            )
        restored = await client.post(f"{API}/restore", headers=headers, json=accepted)
        assert restored.status_code == HTTPStatus.OK, restored.text
        async with harness.database.engine.connect() as conn:
            local_field = str((await registry.get(conn, "Contact")).field(field).id)
            assert local_field != source_field
        exported = await client.post(
            f"{API}/export", headers=headers, json={"selection": [records]}
        )
        assert exported.status_code == HTTPStatus.OK, exported.text
        (local_record,) = json.loads(decode_archive(exported.content)[records])
        assert local_record != source_record
        record = await client.get(f"/api/records/Contact/{local_record}")
        assert record.json()["values"][field] == "First note"
        feed = await client.get(f"/api/collaboration/Contact/{local_record}/feed")
        assert feed.status_code == HTTPStatus.OK, feed.text
        (change,) = [
            item["changes"][field]
            for item in feed.json()["items"]
            if field in item["changes"]
        ]
        assert change["after"] == "First note"
        repeated = await client.post(
            f"{API}/restore",
            headers=headers,
            json=payload | {"archive": accepted["archive"]},
        )
        assert repeated.status_code == HTTPStatus.OK, repeated.text
        feed_again = await client.get(f"/api/collaboration/Contact/{local_record}/feed")
        assert feed_again.json()["items"] == feed.json()["items"]
        again = await client.post(
            f"{API}/export", headers=headers, json={"selection": [records]}
        )
        assert list(json.loads(decode_archive(again.content)[records])) == [
            local_record
        ]

    run_http_scenario(target)
