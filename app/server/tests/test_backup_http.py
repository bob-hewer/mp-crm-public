from __future__ import annotations

import base64
import json
from http import HTTPStatus
from os import urandom
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from mp_crm.core.configuration.backup_archive import decode_archive, encode_archive
from mp_crm.core.configuration.backup_resources import configuration_sections, pack_json
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.records.storage import (
    objects_table,
    task_board_lists,
    task_boards,
    task_list_locations,
)
from mp_crm.records.task_boards import BoardDraft
from tests.test_access_postgres import BUSINESS, setup_access_scenario
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_option_catalogs import catalog_bundle
from tests.test_task_context_postgres import context_entity
from tests.test_task_deadline_postgres import TaskTestRecords
from tests.test_unique_field_sets_postgres import prepare

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_backup_transport_requires_admin_and_roundtrips_zip() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        path = "/api/admin/backup"
        denied = await client.get(path + "/catalogue", headers=case.member_headers)
        assert denied.status_code == HTTPStatus.FORBIDDEN
        malformed = await client.post(
            path + "/preview", headers=case.member_headers, content=b"invalid JSON"
        )
        assert malformed.status_code == HTTPStatus.FORBIDDEN
        keys = await client.get(path + "/catalogue", headers=case.admin_headers)
        assert keys.status_code == HTTPStatus.OK, keys.text
        assert "activeRuns" not in keys.json()
        forbidden_zip = encode_archive({"activeRuns": b"{}"})
        for endpoint in ("preview", "restore"):
            refused = await client.post(
                f"{path}/{endpoint}",
                headers=case.admin_headers,
                json={"archive": base64.b64encode(forbidden_zip).decode()},
            )
            assert refused.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, refused.text
        chosen = f"records:{BUSINESS}"
        assert chosen in keys.json()
        exported = await client.post(
            path + "/export", headers=case.admin_headers, json={"selection": [chosen]}
        )
        assert exported.status_code == HTTPStatus.OK, exported.text
        assert exported.content.startswith(b"PK")
        large_archive = encode_archive(
            decode_archive(exported.content) | {"settings": urandom(2 * 1024 * 1024)}
        )
        data = {
            "archive": base64.b64encode(large_archive).decode(),
            "selection": [chosen],
        }
        denied_large = await client.post(
            path + "/preview", headers=case.member_headers, json=data
        )
        assert denied_large.status_code == HTTPStatus.FORBIDDEN
        for endpoint in ("preview", "restore"):
            response = await client.post(
                f"{path}/{endpoint}", headers=case.admin_headers, json=data
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert response.json()["conflicts"] == []

    run_http_scenario(scenario)


def test_portable_task_owner_links_are_applied_by_the_archive_endpoint() -> None:  # noqa: PLR0915 - full archive roundtrip.
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:  # noqa: PLR0915 - full archive roundtrip.
        csrf, _user = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        task_id = UUID(
            await TaskTestRecords(client, headers).create("Task", name="Planning")
        )
        board_id = uuid4()
        board = BoardDraft(
            id=board_id,
            key="planning",
            name="Release planning",
            allowedTypeIds=("task",),
        ).build()
        base = "/api/admin/backup"
        task_section = "records:Task"
        before = await client.post(
            f"{base}/export", headers=headers, json={"selection": [task_section]}
        )
        assert before.status_code == HTTPStatus.OK, before.text
        tasks = json.loads(decode_archive(before.content)[task_section])
        tasks[str(task_id)]["values"].update(
            boardId=str(board_id), stageId=str(board.default_stage_id)
        )
        owner_key = "BoardProject"
        section = f"entity:{owner_key}"
        payload = {
            "archive": base64.b64encode(
                encode_archive(
                    {
                        section: pack_json(context_entity(owner_key, enabled=True)),
                        task_section: pack_json(tasks),
                        "settings": pack_json(
                            {
                                f'mp_task_board_list/["{owner_key}"]': {
                                    "list_id": owner_key,
                                    "allowed_type_ids": None,
                                    "resource_ids": None,
                                    "record_owner": None,
                                    "crm_owner": owner_key,
                                    "revision": 1,
                                    "default_child_type_id": None,
                                    "crm_options": None,
                                    "auto_schedule_parents": False,
                                },
                                f'mp_task_board/["{board_id}"]': {
                                    "id": str(board_id),
                                    "list_id": owner_key,
                                    "position": 0,
                                    "definition": board.model_dump(
                                        mode="json", by_alias=True
                                    ),
                                },
                            }
                        ),
                        "collaboration": pack_json(
                            {
                                f'mp_task_list_location/["{task_id}"]': {
                                    "task_id": str(task_id),
                                    "kind": "crm",
                                    "crm_id": owner_key,
                                }
                            }
                        ),
                    }
                )
            ).decode()
        }
        discovery = await client.post(f"{base}/preview", headers=headers, json=payload)
        assert discovery.status_code == HTTPStatus.OK, discovery.text
        assert "unresolvedCrmOwners" not in discovery.json()
        selected = payload | {
            "selection": [section, "settings", "collaboration", task_section]
        }
        refused = await client.post(
            f"{base}/restore",
            headers=headers,
            json=payload | {"selection": ["settings", "collaboration"]},
        )
        assert refused.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, refused.text
        async with harness.database.engine.connect() as conn:
            assert (
                await conn.scalar(
                    select(objects_table.c.id).where(objects_table.c.key == owner_key)
                )
                is None
            )
            assert (
                await conn.scalar(
                    select(task_boards.c.id).where(task_boards.c.id == board_id)
                )
                is None
            )
        confirmed = await client.post(f"{base}/preview", headers=headers, json=selected)
        assert confirmed.status_code == HTTPStatus.OK, confirmed.text
        imported = await client.post(f"{base}/restore", headers=headers, json=selected)
        assert imported.status_code == HTTPStatus.OK, imported.text

        inspected = await client.post(
            f"{base}/export", headers=headers, json={"selection": [task_section]}
        )
        current = json.loads(decode_archive(inspected.content)[task_section])
        (inserted,) = current.keys() - {str(task_id)}
        actual = current[inserted]["values"]
        expected = tasks[str(task_id)]["values"]
        assert {
            key: value for key, value in actual.items() if expected.get(key) != value
        }.keys() == {"record_id", "boardId", "stageId"}
        assert current[inserted]["relations"] == {
            key: [{**edge, "source_id": inserted} for edge in edges]
            for key, edges in tasks[str(task_id)]["relations"].items()
        }
        repeated = await client.post(f"{base}/preview", headers=headers, json=selected)
        assert repeated.status_code == HTTPStatus.OK, repeated.text
        assert any(
            row.get("duplicate") and row["section"] == task_section
            for row in repeated.json()["conflicts"]
        ), repeated.text
        (duplicate,) = [
            row
            for row in repeated.json()["conflicts"]
            if row.get("duplicate") and row["section"] == "settings"
        ]
        assert duplicate["title"] == "Release planning"
        assert duplicate["section"] == "settings"
        restored = await client.post(
            f"{base}/restore",
            headers=headers,
            json=selected
            | {"replacements": {duplicate["token"]: duplicate["revision"]}},
        )
        assert restored.status_code == HTTPStatus.OK, restored.text

        async with harness.database.engine.connect() as conn:
            owner_id = await conn.scalar(
                select(objects_table.c.id).where(objects_table.c.key == owner_key)
            )
            assert owner_id is not None
            assert (
                await conn.scalar(
                    select(task_board_lists.c.crm_owner).where(
                        task_board_lists.c.list_id == owner_id
                    )
                )
                == owner_id
            )
            destination_board = await conn.scalar(
                select(task_boards.c.id).where(task_boards.c.list_id == owner_id)
            )
            assert destination_board is not None
            assert destination_board != board_id
            assert duplicate["item"] == f'mp_task_board/["{destination_board}"]'
            assert (
                await conn.scalar(
                    select(task_list_locations.c.crm_id).where(
                        task_list_locations.c.crm_id == owner_id
                    )
                )
                == owner_id
            )

        exported = await client.post(
            f"{base}/export",
            headers=headers,
            json={"selection": ["settings", "collaboration", task_section]},
        )
        assert exported.status_code == HTTPStatus.OK, exported.text
        settings = json.loads(decode_archive(exported.content)["settings"])
        assert (
            settings[f'mp_task_board/["{destination_board}"]']["list_id"] == owner_key
        )
        restored_tasks = json.loads(decode_archive(exported.content)[task_section])
        (restored_task,) = [
            row["values"]
            for row in restored_tasks.values()
            if row["values"].get("boardId") == str(destination_board)
        ]
        assert restored_task["record_id"] != str(task_id)
        assert restored_task["stageId"] != str(board.default_stage_id)
        assert restored_tasks[str(task_id)]["values"]["boardId"] is None

    run_http_scenario(scenario)


def test_factory_sections_replace_in_place_and_custom_sections_get_new_ids() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, _user = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        base = "/api/admin/backup"
        section = "records:ResourceSection"
        selection = {"selection": [section]}
        exported = await client.post(f"{base}/export", headers=headers, json=selection)
        assert exported.status_code == HTTPStatus.OK, exported.text
        factory = json.loads(decode_archive(exported.content)[section])
        assert sorted(row["values"]["kind"] for row in factory.values()) == [
            "equipment",
            "person",
            "place",
        ]
        identity, seed = next(iter(factory.items()))
        name = "Updated factory section"
        new_id = str(uuid4())
        extra = {
            **seed,
            "identity": {**seed["identity"], "id": new_id},
            "values": {**seed["values"], "record_id": new_id, "name": "Custom section"},
        }
        updated = {**seed, "values": {**seed["values"], "name": name}}
        payload = selection | {
            "archive": base64.b64encode(
                encode_archive(
                    {section: pack_json(factory | {identity: updated, new_id: extra})}
                )
            ).decode()
        }
        preview = await client.post(f"{base}/preview", headers=headers, json=payload)
        assert preview.status_code == HTTPStatus.OK, preview.text
        conflicts = {row["item"]: row for row in preview.json()["conflicts"]}
        assert conflicts.keys() == factory.keys()
        chosen = conflicts[identity]
        assert not chosen.get("duplicate")
        result = await client.post(
            f"{base}/restore",
            headers=headers,
            json=payload | {"replacements": {chosen["token"]: chosen["revision"]}},
        )
        assert result.status_code == HTTPStatus.OK, result.text
        exported = await client.post(f"{base}/export", headers=headers, json=selection)
        assert exported.status_code == HTTPStatus.OK, exported.text
        rows = json.loads(decode_archive(exported.content)[section])
        assert factory.keys() <= rows.keys()
        assert rows[identity]["values"]["name"] == name
        (custom_id,) = rows.keys() - factory.keys()
        assert custom_id != new_id
        assert rows[custom_id]["values"]["kind"] == seed["values"]["kind"]

    run_http_scenario(scenario)


def test_initial_preview_offers_catalog_replacement_before_validation() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, _user = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        sections = configuration_sections(
            ConfigurationBundle.parse(catalog_bundle()).payload()
        )
        keys = ["catalogs", "entity:CatalogExample"]
        archive = encode_archive({key: sections[key] for key in keys})
        payload = {"archive": base64.b64encode(archive).decode()}
        path = "/api/admin/backup/preview"
        preview = await client.post(path, headers=headers, json=payload)
        assert preview.status_code == HTTPStatus.OK, preview.text
        report = preview.json()
        conflict = next(
            item for item in report["conflicts"] if item["section"] == "catalogs"
        )
        assert {item["key"] for item in report["sections"]} == set(keys)

        selection = payload | {"selection": keys}
        unresolved = await client.post(path, headers=headers, json=selection)
        assert unresolved.status_code == HTTPStatus.OK
        issues = unresolved.json()["issues"]
        assert issues
        assert all(issue["expected"] == "catalog" for issue in issues)
        assert all(issue["section"] == keys[1] for issue in issues)

        confirmed = await client.post(
            path,
            headers=headers,
            json=selection
            | {"replacements": {conflict["token"]: conflict["revision"]}},
        )
        assert confirmed.status_code == HTTPStatus.OK, confirmed.text
        assert confirmed.json()["issues"] == []

    run_http_scenario(scenario)


def test_selected_preview_reports_each_missing_favorite_dependency() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, _user = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        user_id, preset_id = str(uuid4()), str(uuid4())
        token = "mp_filter_favorite/" + pack_json([preset_id, user_id]).decode()
        archive = encode_archive(
            {
                "preferences": pack_json(
                    {token: {"preset_id": preset_id, "user_id": user_id}}
                )
            }
        )
        data = {
            "archive": base64.b64encode(archive).decode(),
            "selection": ["preferences"],
        }
        path = "/api/admin/backup"
        preview = await client.post(path + "/preview", headers=headers, json=data)
        assert preview.status_code == HTTPStatus.OK, preview.text
        issues = preview.json()["issues"]
        assert {(issue["field"], issue["reference"]) for issue in issues} == {
            ("user_id", user_id),
            ("preset_id", preset_id),
        }
        restore = await client.post(path + "/restore", headers=headers, json=data)
        assert restore.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        after = await client.post(
            path + "/export", headers=headers, json={"selection": ["preferences"]}
        )
        assert after.status_code == HTTPStatus.OK
        assert token not in json.loads(decode_archive(after.content)["preferences"])

    run_http_scenario(scenario)


def test_factory_contact_field_selection_uses_the_accepted_schema() -> None:  # noqa: PLR0915 - two independent installations.
    object_key = "Contact"
    entity, records = f"entity:{object_key}", f"records:{object_key}"
    base = "/api/admin/backup"
    selection = [entity, records]
    archive = b""
    source_record = ""

    async def source(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        nonlocal archive, source_record
        csrf, _ = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        response = await client.get("/api/admin/configuration/export", headers=headers)
        assert response.status_code == HTTPStatus.OK, response.text
        bundle = response.json()["bundle"]
        contact = next(row for row in bundle["entities"] if row["key"] == object_key)
        assert contact["titleField"] == "name"
        assert contact["fields"]["name"]["required"]
        assert "contactCode" not in contact["fields"]
        contact["fields"]["contactCode"] = {"type": "short_text", "required": True}
        proposed = await client.post(
            "/api/admin/configuration/plan", headers=headers, json={"bundle": bundle}
        )
        assert proposed.status_code == HTTPStatus.OK, proposed.text
        plan = proposed.json()
        published = await client.post(
            "/api/admin/configuration/publish",
            headers=headers,
            json={
                "bundle": bundle,
                "expectedRevision": plan["baseRevision"],
                "expectedSourceDigest": plan["sourceDigest"],
            },
        )
        assert published.status_code == HTTPStatus.OK, published.text
        source_record = await TaskTestRecords(client, headers).create(
            object_key,
            name="Synthetic contact",
            contactCode="SRC-42",
        )
        exported = await client.post(
            f"{base}/export", headers=headers, json={"selection": selection}
        )
        assert exported.status_code == HTTPStatus.OK, exported.text
        archive = exported.content

    async def destination(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        headers = {"X-CSRF-Token": csrf}
        payload = {"archive": base64.b64encode(archive).decode()}
        discovery = await client.post(f"{base}/preview", headers=headers, json=payload)
        assert discovery.status_code == HTTPStatus.OK, discovery.text
        initial = next(
            row for row in discovery.json()["sections"] if row["key"] == records
        )
        assert initial["schemaSource"] == "destination"
        assert "name" in initial["required"]
        assert "contactCode" in initial["archiveFields"]
        assert "contactCode" in initial["archiveRequired"]
        assert "contactCode" not in initial["fields"]
        conflict = next(
            c for c in discovery.json()["conflicts"] if c["section"] == entity
        )
        chosen = payload | {
            "selection": selection,
            "replacements": {conflict["token"]: conflict["revision"]},
        }
        # A cached selection can also name a field removed before the upload.
        stale = chosen | {"fields": {records: [*initial["fields"], "retiredCode"]}}

        invalid = await client.post(f"{base}/preview", headers=headers, json=stale)
        assert invalid.status_code == HTTPStatus.OK, invalid.text
        assert {
            (i["section"], i["field"], i["reason"]) for i in invalid.json()["issues"]
        } == {
            (records, "contactCode", "missingRequiredField"),
            (records, "retiredCode", "unknownSelectedField"),
        }
        assert all(
            issue["schemaSource"] == "archive" for issue in invalid.json()["issues"]
        )
        rejected = await client.post(f"{base}/restore", headers=headers, json=stale)
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, rejected.text
        assert rejected.json()["error"]["details"]["issues"] == invalid.json()["issues"]
        before = await client.post(
            f"{base}/export", headers=headers, json={"selection": selection}
        )
        assert before.status_code == HTTPStatus.OK, before.text
        unchanged = decode_archive(before.content)
        assert json.loads(unchanged[records]) == {}
        assert "contactCode" not in json.loads(unchanged[entity])["fields"]

        preview = await client.post(f"{base}/preview", headers=headers, json=chosen)
        assert preview.status_code == HTTPStatus.OK, preview.text
        assert preview.json()["issues"] == []
        section = next(
            row for row in preview.json()["sections"] if row["key"] == records
        )
        assert section["schemaSource"] == "archive"
        assert section["fields"] == initial["archiveFields"]
        assert section["required"] == initial["archiveRequired"]
        assert "contactCode" in section["required"]
        assert "retiredCode" not in section["fields"]
        for attempt in range(2):
            restored = await client.post(
                f"{base}/restore", headers=headers, json=chosen
            )
            assert restored.status_code == HTTPStatus.OK, restored.text
            assert restored.json()["changedRecords"] == (1 if attempt == 0 else 0)
            again = await client.post(f"{base}/preview", headers=headers, json=chosen)
            assert again.status_code == HTTPStatus.OK, again.text
            assert again.json()["issues"] == []
            assert any(
                row["section"] == records and row.get("duplicate")
                for row in again.json()["conflicts"]
            )

        exported = await client.post(
            f"{base}/export", headers=headers, json={"selection": [records]}
        )
        assert exported.status_code == HTTPStatus.OK, exported.text
        (target_record,) = json.loads(decode_archive(exported.content)[records])
        assert target_record != source_record
        current = await client.get(
            f"/api/records/{object_key}/{target_record}", headers=headers
        )
        assert current.status_code == HTTPStatus.OK, current.text
        assert current.json()["values"]["contactCode"] == "SRC-42"

    run_http_scenario(source)
    run_http_scenario(destination)


def test_backup_preview_reports_duplicate_payment_allocation() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api, line, payment, _ = await prepare(client, harness)
        item = await api.create(
            "PaymentItem", payment=payment.id, serviceItem=line.id, amount="1.00"
        )
        section = "records:PaymentItem"
        base = "/api/admin/backup"
        export = await client.post(base + "/export", json={"selection": [section]})
        assert export.status_code == HTTPStatus.OK, export.text
        rows = json.loads(decode_archive(export.content)[section])
        duplicate = rows[item.id]
        incoming = str(uuid4())
        duplicate["identity"]["id"] = incoming
        duplicate["values"].update(record_id=incoming, name="Another allocation")
        for edges in duplicate["relations"].values():
            for edge in edges:
                edge["source_id"] = incoming
        archive = encode_archive({section: pack_json({incoming: duplicate})})
        payload = {
            "selection": [section],
            "archive": base64.b64encode(archive).decode(),
        }
        preview = await client.post(base + "/preview", json=payload)
        assert preview.status_code == HTTPStatus.OK, preview.text
        assert any(
            issue["reason"] == "uniqueConflict"
            and issue["field"] == "paymentLine"
            for issue in preview.json()["issues"]
        ), preview.text
        rejected = await client.post(base + "/restore", json=payload)
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, rejected.text
        await api.check(payment, amount=100)

    run_http_scenario(scenario)
