"""Real presentation responses prove selection dependencies for local patches."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.models import RecordQuery
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.presentation.kanban_queries import KanbanQueries
from mp_crm.presentation.requests import KanbanBoardQuery, KanbanPageQuery
from mp_crm.presentation.table_queries import TableQueries
from tests.presentation_support import ENTITY, apply, create, document, layout
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario
from tests.value_assertions import object_items, object_value

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_table_and_kanban_proofs_match_real_selection_and_aggregate_changes() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness, layouts=(layout(), layout(kind="kanban")))
        first = await create(harness, admin.id, "A", amount="2.00")
        second = await create(harness, admin.id, "B", amount="3.00")
        table = await harness.container.get(TableQueries)
        kanban = await harness.container.get(KanbanQueries)
        commands = await harness.container.get(AuthorizedRecordCommands)
        initial = await table.page(admin.id, ENTITY, RecordQuery())
        assert initial["selectionDependencies"] == ["group", "owner"]
        assert initial["modelRevision"] == first.model_revision
        ordered = await table.page(admin.id, ENTITY, RecordQuery(sort_field="name"))
        assert ordered["selectionDependencies"] == ["group", "name", "owner"]
        changed = await commands.update(
            admin.id,
            ENTITY,
            first.id,
            RecordPatch(first.version, first.model_revision, {"secret": "unrelated"}),
        )
        after = await table.page(admin.id, ENTITY, RecordQuery())
        assert [row["id"] for row in object_items(after["items"])] == [
            row["id"] for row in object_items(initial["items"])
        ]
        assert after["total"] == initial["total"]
        board = await kanban.board(admin.id, ENTITY, KanbanBoardQuery())
        assert board["selectionDependencies"] == ["amount", "group", "owner", "status"]
        for page in object_items(board["pages"]):
            assert page["selectionDependencies"] == board["selectionDependencies"]
        cards = await kanban.cards(admin.id, ENTITY, KanbanPageQuery("todo"))
        assert cards["selectionDependencies"] == board["selectionDependencies"]
        await commands.update(
            admin.id,
            ENTITY,
            changed.id,
            RecordPatch(
                changed.version, changed.model_revision, {"amount": "7.00", "name": "Z"}
            ),
        )
        after_board = await kanban.board(admin.id, ENTITY, KanbanBoardQuery())
        assert after_board["columns"] != board["columns"]
        after_ordered = await table.page(
            admin.id, ENTITY, RecordQuery(sort_field="name")
        )
        assert [row["id"] for row in object_items(after_ordered["items"])] == [
            str(second.id),
            str(first.id),
        ]

    run_identity_scenario(scenario)


def test_table_includes_service_image_for_title_avatar_outside_list_layout() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        source = document()
        fields = cast("dict[str, object]", source["fields"])
        fields["recordImage"] = {"type": "image", "config": {"mode": "avatar"}}
        await apply(harness, source, (layout(fields=("name",)),))
        record = await create(harness, case.admin_id, "Avatar")
        files: list[str] = []
        for size in (0, 64, 128, 256, 1024):
            uploaded = await client.post(
                f"/api/collaboration/{ENTITY}/attachments",
                headers=case.admin_headers,
                json={
                    "recordId": str(record.id),
                    "fieldKey": "recordImage",
                    "filename": f"image-{size}.png",
                    "content": "YQ==",
                },
            )
            assert uploaded.status_code == HTTPStatus.OK, uploaded.text
            files.append(uploaded.json()["id"])
        image = {
            "original": files[0],
            "crop": {"x": 0, "y": 0, "size": 1},
            "variants": {
                str(size): identity
                for size, identity in zip((64, 128, 256, 1024), files[1:], strict=True)
            },
        }
        current = await client.get(
            f"/api/records/{ENTITY}/{record.id}", headers=case.admin_headers
        )
        assert current.status_code == HTTPStatus.OK, current.text
        saved = await client.patch(
            f"/api/records/{ENTITY}/{record.id}",
            headers=case.admin_headers,
            json={
                "expectedVersion": current.json()["version"],
                "modelRevision": current.json()["modelRevision"],
                "values": {"recordImage": image},
            },
        )
        assert saved.status_code == HTTPStatus.OK, saved.text
        page = await client.post(
            f"/api/views/{ENTITY}/table/query",
            headers=case.admin_headers,
            json={"limit": 50},
        )
        assert page.status_code == HTTPStatus.OK, page.text
        rows = object_items(page.json()["items"])
        assert len(rows) == 1
        assert rows[0]["id"] == str(record.id)
        assert object_value(rows[0]["values"])["recordImage"] == image

    run_http_scenario(scenario)
