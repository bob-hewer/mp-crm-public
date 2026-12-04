"""Optional root hydration through real HTTP, ACL, typed edges and PostgreSQL."""

from __future__ import annotations

import json
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.records.definitions import parse_definition
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_relation_previews_batch_postgres import documents, reference, seed_edges

if TYPE_CHECKING:
    import httpx

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
PAGE_ROWS = 100
FIELD_COUNT = 50
TARGET_COUNT = 3
OUTPUT_BUDGET = 5000
TABLE_LIMIT = 2


def hydration(fields: list[str], limit: int = 50) -> dict[str, str]:
    return {"hydrateRelations": json.dumps({"fields": fields, "limit": limit})}


def decorated_documents() -> list[dict[str, object]]:
    result = documents()
    anchor = result[0]
    fields = cast("dict[str, object]", anchor["fields"])
    relations = cast("dict[str, object]", anchor["relations"])
    fields["retired"] = {"type": "relation_many", "archived": True}
    relations["retired"] = {
        "kind": "many_to_many",
        "sourceField": "retired",
        "target": "BatchOther",
        "archived": True,
    }
    target = result[1]
    target["titleField"] = "caption"
    cast("dict[str, object]", target["fields"]).update(
        {
            "caption": {
                "type": "short_text",
                "formula": {"enabled": True, "expression": "upper(secret)"},
            },
            "recordImage": {"type": "image", "config": {"mode": "avatar"}},
        }
    )
    return result


def test_root_optional_hydration_directions_poly_empty_and_unavailable() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, decorated_documents())
        writer = await harness.container.get(RecordWriter)
        anchors = [
            await writer.create("BatchAnchor", {"name": name}) for name in ("A", "B")
        ]
        targets = [
            await writer.create(
                "BatchTarget", {"name": str(index), "secret": f"Title{index}"}
            )
            for index in range(TARGET_COUNT)
        ]
        other = await writer.create("BatchOther", {"name": "Other"})
        await seed_edges(
            harness,
            "BatchAnchor",
            "targets",
            tuple((reference(anchors[0]), reference(target)) for target in targets),
        )
        await seed_edges(
            harness,
            "BatchAnchor",
            "parent",
            (
                (reference(anchors[0]), reference(other)),
                (reference(anchors[1]), reference(targets[0])),
            ),
        )
        url = f"/api/records/BatchAnchor/{anchors[0].id}"
        legacy = await client.get(url, headers=case.admin_headers)
        assert legacy.status_code == HTTPStatus.OK, legacy.text
        assert "relationPreviews" not in legacy.json()
        result = await client.get(
            url,
            headers=case.admin_headers,
            params=hydration(["targets", "parent", "retired", "name", "unknown"], 2),
        )
        assert result.status_code == HTTPStatus.OK, result.text
        root = result.json()
        previews = root["relationPreviews"]
        assert previews["retired"] is None
        assert previews["name"] is None
        assert previews["unknown"] is None
        page = previews["targets"]
        assert len(page["items"]) == TABLE_LIMIT
        assert page["total"] == TARGET_COUNT
        assert page["complete"] is False
        assert page["atVersion"] == root["version"]
        assert page["modelRevision"] == root["modelRevision"]
        assert page["dependencies"] == ["BatchTarget"]
        assert [(row["id"], row["referenceLabel"]) for row in page["items"]] == [
            (str(target.id), str(target.values["secret"]).upper())
            for target in sorted(targets, key=lambda row: (row.created_at, row.id))[
                :TABLE_LIMIT
            ]
        ]
        assert all("relationPreviews" not in row for row in page["items"])
        assert all(set(row["values"]) == {"recordImage"} for row in page["items"])
        assert previews["parent"]["items"][0]["objectKey"] == "BatchOther"
        assert previews["parent"]["dependencies"] == ["BatchTarget", "BatchOther"]
        assert previews["parent"]["complete"] is True

        empty = await client.get(
            f"/api/records/BatchAnchor/{anchors[1].id}",
            headers=case.admin_headers,
            params=hydration(["targets", "parent"]),
        )
        assert empty.status_code == HTTPStatus.OK, empty.text
        assert empty.json()["relationPreviews"]["targets"]["items"] == []
        assert empty.json()["relationPreviews"]["targets"]["total"] == 0
        assert empty.json()["relationPreviews"]["targets"]["complete"] is True
        assert empty.json()["relationPreviews"]["targets"]["dependencies"] == [
            "BatchTarget"
        ]
        assert empty.json()["relationPreviews"]["parent"]["items"][0]["id"] == str(
            targets[0].id
        )
        reverse = await client.get(
            f"/api/records/BatchTarget/{targets[0].id}",
            headers=case.admin_headers,
            params=hydration(["anchors"]),
        )
        assert reverse.status_code == HTTPStatus.OK, reverse.text
        assert reverse.json()["relationPreviews"]["anchors"]["items"][0]["id"] == str(
            anchors[0].id
        )
        assert reverse.json()["relationPreviews"]["anchors"]["dependencies"] == [
            "BatchAnchor"
        ]
        clear = await client.get(url, headers=case.admin_headers, params=hydration([]))
        assert clear.json()["relationPreviews"] == {}
        for value in (
            {"limit": 50},
            {"fields": None},
            {"fields": ["targets"] * 2},
            {"fields": ["targets"], "limit": 51},
        ):
            invalid = await client.get(
                url,
                headers=case.admin_headers,
                params={"hydrateRelations": json.dumps(value)},
            )
            assert invalid.status_code == HTTPStatus.UNPROCESSABLE_ENTITY

        await assert_table_transport(client, case.admin_headers)

    run_http_scenario(scenario)


async def assert_table_transport(
    client: httpx.AsyncClient, headers: dict[str, str]
) -> None:
    table_url = "/api/views/BatchAnchor/table/query"
    old_table = await client.post(table_url, headers=headers, json={})
    assert old_table.status_code == HTTPStatus.OK, old_table.text
    assert all("relationPreviews" not in row for row in old_table.json()["items"])
    table = await client.post(
        table_url, headers=headers, json={"hydrateRelations": {"limit": TABLE_LIMIT}}
    )
    assert table.status_code == HTTPStatus.OK, table.text
    for row in table.json()["items"]:
        assert set(row["relationPreviews"]) == {"owner", "targets", "parent"}
    # A missing relation is absent from the implicit list layout. An explicit
    # request still reports it as unavailable alongside the configured field.
    explicit = await client.post(
        table_url,
        headers=headers,
        json={
            "hydrateRelations": {"fields": ["targets", "tasks"], "limit": TABLE_LIMIT}
        },
    )
    assert explicit.status_code == HTTPStatus.OK, explicit.text
    for original, row in zip(
        table.json()["items"], explicit.json()["items"], strict=True
    ):
        assert row["id"] == original["id"]
        assert row["relationPreviews"] == {
            "targets": original["relationPreviews"]["targets"],
            "tasks": None,
        }
    source = old_table.json()
    known = {
        key: source[key]
        for key in ("policyRevision", "modelRevision", "payloadRevision")
    } | {
        "items": [
            {"id": row["id"], "version": row["version"], "fields": list(row["values"])}
            for row in source["items"]
        ]
    }
    reused = await client.post(
        table_url,
        headers=headers,
        json={
            "hydrateRelations": {"limit": TABLE_LIMIT},
            "knownRecords": known,
        },
    )
    assert reused.status_code == HTTPStatus.OK, reused.text
    expected = {row["id"]: row for row in table.json()["items"]}
    for row in reused.json()["items"]:
        assert row["reuseValues"] is True
        assert "values" not in row
        assert row["relationPreviews"] == expected[row["id"]]["relationPreviews"]
    empty_table = await client.post(
        table_url, headers=headers, json={"hydrateRelations": {"fields": []}}
    )
    assert all(row["relationPreviews"] == {} for row in empty_table.json()["items"])
    # The generic query remains legacy; no second hydration endpoint is created.
    generic = await client.post(
        "/api/records/BatchAnchor/query",
        headers=headers,
        json={"hydrateRelations": {"fields": ["targets"]}},
    )
    assert generic.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


async def upload_image(
    client: httpx.AsyncClient, headers: dict[str, str], target: RecordResult
) -> dict[str, object]:
    files: list[str] = []
    for size in (0, 64, 128, 256, 1024):
        response = await client.post(
            "/api/collaboration/BatchTarget/attachments",
            headers=headers,
            json={
                "recordId": str(target.id),
                "fieldKey": "recordImage",
                "filename": f"image-{size}.png",
                "content": "YQ==",
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        files.append(response.json()["id"])
    value: dict[str, object] = {
        "original": files[0],
        "crop": {"x": 0, "y": 0, "size": 1},
        "variants": dict(zip(("64", "128", "256", "1024"), files[1:], strict=True)),
    }
    url = f"/api/records/BatchTarget/{target.id}"
    current = (await client.get(url, headers=headers)).json()
    patched = await client.patch(
        url,
        headers=headers,
        json={
            "expectedVersion": current["version"],
            "modelRevision": current["modelRevision"],
            "values": {"recordImage": value},
        },
    )
    assert patched.status_code == HTTPStatus.OK, patched.text
    return value


def test_hydration_uses_computed_title_but_never_hidden_inputs_or_image() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, decorated_documents())
        writer = await harness.container.get(RecordWriter)
        anchor = await writer.create("BatchAnchor", {"name": "A"})
        target = await writer.create(
            "BatchTarget", {"name": "Raw", "secret": "private"}
        )
        image = await upload_image(client, case.admin_headers, target)
        await seed_edges(
            harness, "BatchAnchor", "targets", ((reference(anchor), reference(target)),)
        )
        await seed_edges(
            harness,
            "BatchAnchor",
            "owner",
            ((reference(anchor), reference(await harness.bootstrap())),),
        )
        rules = (
            Permission("BatchAnchor", "read", "all"),
            Permission("BatchTarget", "read", "all"),
            Permission("BatchTarget", "read", "denied", "secret"),
            Permission("User", "read", "all"),
        )
        await permission_rules(harness, case, *rules)
        await assign_test_role(harness, case)
        url = f"/api/records/BatchAnchor/{anchor.id}"
        response = await client.get(
            url, headers=case.member_headers, params=hydration(["targets", "owner"])
        )
        assert response.status_code == HTTPStatus.OK, response.text
        row = response.json()["relationPreviews"]["targets"]["items"][0]
        assert row["referenceLabel"] == "PRIVATE"
        assert row["referenceReadable"] is True
        assert row["referencePresentation"] == {"open": "record", "hasImage": True}
        assert row["values"] == {"recordImage": image}
        user = response.json()["relationPreviews"]["owner"]["items"][0]
        assert user["referencePresentation"] == {"open": None, "hasImage": True}

        await permission_rules(
            harness,
            case,
            *rules,
            Permission("BatchTarget", "read", "denied", "recordImage"),
            Permission("$admin.users", "read", "all"),
        )
        hidden_image = await client.get(
            url, headers=case.member_headers, params=hydration(["targets", "owner"])
        )
        assert hidden_image.status_code == HTTPStatus.OK, hidden_image.text
        row = hidden_image.json()["relationPreviews"]["targets"]["items"][0]
        assert row["referenceLabel"] == "PRIVATE"
        assert row["values"] == {}
        assert row["referencePresentation"] == {"open": "record", "hasImage": False}
        assert (
            hidden_image.json()["relationPreviews"]["owner"]["items"][0][
                "referencePresentation"
            ]["open"]
            == "user"
        )

        await permission_rules(
            harness,
            case,
            *rules,
            Permission("BatchTarget", "read", "denied", "caption"),
        )
        hidden_title = await client.get(
            url, headers=case.member_headers, params=hydration(["targets"])
        )
        assert hidden_title.json()["relationPreviews"]["targets"]["items"][0][
            "referenceLabel"
        ] == str(target.id)
        await permission_rules(
            harness,
            case,
            Permission("BatchAnchor", "read", "all"),
            Permission("BatchTarget", "read", "denied"),
        )
        restricted = await client.get(
            url, headers=case.member_headers, params=hydration(["targets"])
        )
        assert restricted.status_code == HTTPStatus.OK, restricted.text
        row = restricted.json()["relationPreviews"]["targets"]["items"][0]
        assert row["referenceLabel"] == "PRIVATE"
        assert row["referenceReadable"] is False
        assert row["referencePresentation"] == {"open": None, "hasImage": False}
        assert row["values"] == {}
        assert row["version"] == 1
        assert row["createdBy"] is None
        assert row["updatedBy"] is None
        assert (
            await client.get(
                f"/api/records/BatchTarget/{target.id}", headers=case.member_headers
            )
        ).status_code == HTTPStatus.FORBIDDEN
        await permission_rules(
            harness,
            case,
            Permission("BatchAnchor", "read", "all"),
            Permission("BatchAnchor", "read", "denied", "targets"),
        )
        hidden = await client.get(
            url, headers=case.member_headers, params=hydration(["targets"])
        )
        assert hidden.json()["relationPreviews"] == {"targets": None}

    run_http_scenario(scenario)


def test_table_selection_is_existing_published_columns_not_card_visibility() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        definitions = decorated_documents()
        fields = cast("dict[str, dict[str, object]]", definitions[0]["fields"])
        fields["parent"]["presentation"] = {"list": False}
        layout: dict[str, object] = {
            "formatVersion": 3,
            "entity": "BatchAnchor",
            "kind": "list",
            "blocks": [
                {
                    "key": "main",
                    "rows": [
                        {
                            "key": "row",
                            "columns": [
                                {
                                    "key": "column",
                                    "fields": ["name", "targets", "parent"],
                                }
                            ],
                        }
                    ],
                }
            ],
        }
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [parse_definition(document) for document in definitions],
                publication=PublicationOptions(layout_sources=(layout,)),
            )
        anchor = await (await harness.container.get(RecordWriter)).create(
            "BatchAnchor", {"name": "A"}
        )
        url = "/api/views/BatchAnchor/table/query"
        default = await client.post(
            url, headers=case.admin_headers, json={"hydrateRelations": {"limit": 2}}
        )
        assert default.status_code == HTTPStatus.OK, default.text
        assert set(default.json()["items"][0]["relationPreviews"]) == {"targets"}
        explicit = await client.post(
            url,
            headers=case.admin_headers,
            json={
                "hydrateRelations": {
                    "fields": ["targets", "parent", "owner", "name", "unknown"],
                    "limit": 2,
                }
            },
        )
        assert explicit.status_code == HTTPStatus.OK, explicit.text
        previews = explicit.json()["items"][0]["relationPreviews"]
        assert previews["targets"]["complete"] is True
        assert {key: value for key, value in previews.items() if key != "targets"} == {
            "parent": None,
            "owner": None,
            "name": None,
            "unknown": None,
        }
        card = await client.get(
            f"/api/records/BatchAnchor/{anchor.id}",
            headers=case.admin_headers,
            params=hydration(["owner", "parent"]),
        )
        assert card.status_code == HTTPStatus.OK, card.text
        assert all(
            value is not None for value in card.json()["relationPreviews"].values()
        )

    run_http_scenario(scenario)


def test_wide_page_uniform_budget_and_legacy_opt_out() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        keys = [f"links{index}" for index in range(FIELD_COUNT + 1)]
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": "HydrationWide",
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text"},
                        **{key: {"type": "relation_many"} for key in keys},
                    },
                    "relations": {
                        key: {
                            "kind": "many_to_many",
                            "sourceField": key,
                            "target": "HydrationTarget",
                        }
                        for key in keys
                    },
                },
                {
                    "formatVersion": 2,
                    "key": "HydrationTarget",
                    "titleField": "name",
                    "fields": {"name": {"type": "short_text"}},
                },
            ],
        )
        writer = await harness.container.get(RecordWriter)
        anchors = [
            await writer.create("HydrationWide", {"name": str(index)})
            for index in range(PAGE_ROWS)
        ]
        targets = [
            await writer.create("HydrationTarget", {"name": str(index)})
            for index in range(TARGET_COUNT)
        ]
        pairs = tuple(
            (reference(anchor), reference(target))
            for anchor in anchors
            for target in targets
        )
        for key in keys[:FIELD_COUNT]:
            await seed_edges(harness, "HydrationWide", key, pairs)
        url = "/api/views/HydrationWide/table/query"
        response = await client.post(
            url,
            headers=case.admin_headers,
            json={
                "limit": PAGE_ROWS,
                "hydrateRelations": {"fields": keys[:FIELD_COUNT], "limit": 50},
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        rows = response.json()["items"]
        assert len(rows) == PAGE_ROWS
        previews = [page for row in rows for page in row["relationPreviews"].values()]
        assert all(
            len(page["items"]) == 1
            and page["total"] == TARGET_COUNT
            and page["complete"] is False
            for page in previews
        )
        assert sum(len(page["items"]) for page in previews) == OUTPUT_BUDGET
        assert all(
            page["atVersion"] == row["version"]
            for row in rows
            for page in row["relationPreviews"].values()
        )
        # Existing objects above the new opt-in boundary continue to load normally.
        legacy = await client.post(
            url, headers=case.admin_headers, json={"limit": PAGE_ROWS}
        )
        assert legacy.status_code == HTTPStatus.OK, legacy.text
        assert all("relationPreviews" not in row for row in legacy.json()["items"])
        for options in ({"limit": 2}, {"fields": keys}):
            forged = await client.post(
                url, headers=case.admin_headers, json={"hydrateRelations": options}
            )
            assert forged.status_code == HTTPStatus.UNPROCESSABLE_ENTITY

    run_http_scenario(scenario)
