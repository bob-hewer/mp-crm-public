"""Shared tags use the same guarded membership across Task and CRM."""

from __future__ import annotations

import json
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CRM = "LegacyTags"


async def active_tags(
    records: TaskTestRecords, key: str, record_id: str, field: str
) -> dict[str, object]:
    response = await records.client.get(
        f"/api/records/{key}/{record_id}",
        headers=records.headers,
        params={"hydrateRelations": json.dumps({"fields": [field]})},
    )
    assert response.status_code == HTTPStatus.OK, response.text
    return cast("dict[str, object]", response.json()["relationPreviews"][field])


async def filtered_count(
    records: TaskTestRecords, key: str, condition: dict[str, object]
) -> int:
    response = await records.client.post(
        f"/api/records/{key}/query",
        headers=records.headers,
        json={"filters": [condition]},
    )
    assert response.status_code == HTTPStatus.OK, response.text
    return int(response.json()["total"])


def test_shared_and_private_tags_use_guarded_memberships() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [
                    parse_definition(
                        {
                            "formatVersion": 2,
                            "key": CRM,
                            "titleField": "name",
                            "fields": {
                                "name": {"type": "short_text", "required": True},
                                "tags": {"type": "short_text"},
                            },
                        }
                    )
                ],
            )
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission(CRM, "read", "all"),
            Permission(CRM, "update", "all"),
            Permission(CRM, "relate", "all"),
            Permission("Tag", "read", "all"),
            Permission("Tag", "create", "all"),
            Permission("Tag", "relate", "all"),
            Permission("Task", "read", "all"),
        )
        await assign_test_role(harness, case)
        admin = TaskTestRecords(client, case.admin_headers)
        member = TaskTestRecords(client, case.member_headers)
        shared = await admin.create("Tag", name="Shared", color="#cc2233")
        private = await admin.create("Tag", name="Owner only", isPrivate=True)
        mine = await member.create("Tag", name="Member only", isPrivate=True)
        record = await admin.create(CRM, name="Campaign", tags="Inherited")
        await admin.patch(CRM, record, crmTags=[private])
        assert (await member.get(CRM, record))["values"] == {
            "name": "Campaign",
            "tags": "Inherited",
        }
        assert (
            await filtered_count(member, CRM, {"field": "crmTags", "op": "is_null"})
            == 1
        )
        assert (
            await filtered_count(
                member,
                CRM,
                {
                    "field": "crmTags",
                    "op": "has",
                    "value": {"objectKey": "Tag", "recordId": private},
                },
            )
            == 0
        )
        await member.patch(CRM, record, crmTags=[shared, mine])
        preview = await active_tags(admin, CRM, record, "crmTags")
        assert {
            item["id"] for item in cast("list[dict[str, object]]", preview["items"])
        } == {
            shared,
            private,
        }
        member_preview = await active_tags(member, CRM, record, "crmTags")
        assert {
            item["id"]
            for item in cast("list[dict[str, object]]", member_preview["items"])
        } == {
            shared,
            mine,
        }
        task = await admin.create("Task", name="Record vocals", tags=[shared, private])
        assert (await member.get("Task", task))["id"] == task
        task_tags = await active_tags(member, "Task", task, "tags")
        assert task_tags["total"] == 1
        linked_tag = cast("list[dict[str, object]]", task_tags["items"])[0]
        assert linked_tag["referencePresentation"] == {
            "open": "record",
            "hasImage": False,
            "color": "#cc2233",
        }
        untagged = await admin.create("Task", name="Mix vocals")
        candidates = await client.post(
            "/api/relations/Task/tags/candidates",
            headers=case.admin_headers,
            json={"anchor": {"objectKey": "Task", "recordId": untagged}, "query": {}},
        )
        assert candidates.status_code == HTTPStatus.OK, candidates.text
        colors = {
            item["id"]: item["referencePresentation"]
            for item in candidates.json()["items"]
        }
        assert colors[shared]["color"] == "#cc2233"
        assert "color" not in colors[private]
        assert (
            await client.get(
                f"/api/records/Tag/{private}",
                headers=case.member_headers,
            )
        ).status_code == HTTPStatus.NOT_FOUND
        assert (
            await client.get(
                f"/api/records/Tag/{mine}",
                headers=case.admin_headers,
            )
        ).status_code == HTTPStatus.NOT_FOUND

    run_http_scenario(scenario)
