"""Real SQL and ACL checks for dynamic field and actor operands."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions, set_test_project

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_versioned_filter_compiles_exact_integer_and_text_operations_in_postgres() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        key = "VersionedCondition"
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": key,
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text"},
                        "amount": {"type": "integer"},
                        "other": {"type": "integer"},
                        "prefix": {"type": "short_text"},
                    },
                }
            ],
        )
        writer = await harness.container.get(RecordWriter)
        selected = await writer.create(key, {"name": "Suffix", "amount": 1})
        await writer.create(
            key, {"name": "Other", "amount": 1, "other": 2, "prefix": "X"}
        )
        for field, source in (
            ("amount", "currentRecord.values.other * currentRecord.values.other + 1"),
            ("name", 'currentRecord.values.prefix . "Suffix"'),
        ):
            for value, expected in (
                (source, []),
                ({"source": source, "version": 2}, [str(selected.id)]),
            ):
                response = await client.post(
                    f"/api/records/{key}/query",
                    headers=case.admin_headers,
                    json={
                        "filters": [
                            {"field": field, "op": "eq", "value": {"$expr": value}}
                        ]
                    },
                )
                assert response.status_code == HTTPStatus.OK, response.text
                assert [row["id"] for row in response.json()["items"]] == expected

        extreme = await writer.create(
            key, {"name": "Minimum bigint", "amount": 0, "other": -(2**63)}
        )
        response = await client.post(
            f"/api/records/{key}/query",
            headers=case.admin_headers,
            json={
                "filters": [
                    {
                        "field": "amount",
                        "op": "eq",
                        "value": {
                            "$expr": {
                                "source": (
                                    "abs(currentRecord.values.other) "
                                    "- 9223372036854775807 - 1"
                                ),
                                "version": 2,
                            }
                        },
                    }
                ]
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert [row["id"] for row in response.json()["items"]] == [str(extreme.id)]

    run_http_scenario(scenario)


def test_dynamic_operands_share_actor_and_related_row_permissions() -> None:  # noqa: PLR0915
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:  # noqa: PLR0915
        case = await setup_access_scenario(client, harness)
        documents = relation_documents(owner=True)
        item_fields = documents[1]["fields"]
        assert isinstance(item_fields, dict)
        item_fields["alias"] = {"type": "short_text"}
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        relations = await harness.container.get(AuthorizedRelations)
        project = await writer.create("CalcProject", {"name": "Visible"})
        visible = await writer.create(
            "CalcItem", {"name": "Visible", "alias": "Visible", "amount": "1"}
        )
        hidden = await writer.create(
            "CalcItem", {"name": "Hidden", "alias": "Hidden", "amount": "2"}
        )
        current = await set_test_project(harness, case.admin_id, visible, project)
        await set_test_project(harness, case.admin_id, hidden, project)
        await relations.mutate(
            case.admin_id,
            RelationRequest(
                RelationAddress(
                    "CalcItem", "owner", RecordReference("CalcItem", visible.id)
                ),
                current.version,
                current.model_revision,
                "set",
                RecordReference("User", case.member_id),
            ),
        )
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "all"),
            Permission("CalcItem", "read", "own"),
            Permission("User", "read", "all"),
        )
        await assign_test_role(harness, case)

        async def query(
            object_key: str,
            filters: list[object],
            expected: set[str],
            *,
            admin: bool = False,
        ) -> None:
            response = await client.post(
                f"/api/records/{object_key}/query",
                headers=case.admin_headers if admin else case.member_headers,
                json={"filters": filters},
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert {row["id"] for row in response.json()["items"]} == expected
            counted = await client.post(
                f"/api/records/{object_key}/count",
                headers=case.admin_headers if admin else case.member_headers,
                json={"filters": filters},
            )
            assert counted.status_code == HTTPStatus.OK, counted.text
            assert counted.json()["count"] == len(expected)

        picker = await client.post(
            "/api/relations/filter-candidates",
            headers=case.member_headers,
            json={
                "objectKey": "CalcItem",
                "fieldKey": "owner",
                "relatedObject": "User",
                "query": {"limit": 20},
            },
        )
        assert picker.status_code == HTTPStatus.OK, picker.text
        assert str(case.member_id) in {row["id"] for row in picker.json()["items"]}
        wrong_target = await client.post(
            "/api/relations/filter-candidates",
            headers=case.member_headers,
            json={
                "objectKey": "CalcItem",
                "fieldKey": "owner",
                "relatedObject": "CalcProject",
                "query": {"limit": 20},
            },
        )
        assert wrong_target.status_code != HTTPStatus.OK

        for operator, expected in (("eq", {str(visible.id)}), ("ne", set[str]())):
            await query(
                "CalcItem",
                [
                    {
                        "field": "owner",
                        "op": operator,
                        "value": {"$context": "current_user"},
                    }
                ],
                expected,
            )
        reference = {"objectKey": "CalcProject", "recordId": str(project.id)}
        for operator, value, expected in (
            ("eq", reference, {str(visible.id)}),
            ("ne", reference, set[str]()),
            ("in", [reference], {str(visible.id)}),
            ("not_in", [reference], set[str]()),
            ("in", [], set[str]()),
            ("not_in", [], {str(visible.id)}),
        ):
            await query(
                "CalcItem",
                [{"field": "project", "op": operator, "value": value}],
                expected,
            )
        await query(
            "CalcItem",
            [{"field": "project", "op": "eq", "value": {"$field": "project"}}],
            {str(visible.id), str(hidden.id)},
            admin=True,
        )
        await query(
            "CalcItem",
            [{"field": "project", "op": "ne", "value": {"$field": "project"}}],
            set[str](),
            admin=True,
        )
        incompatible = await client.post(
            "/api/records/CalcItem/query",
            headers=case.admin_headers,
            json={
                "filters": [
                    {"field": "owner", "op": "eq", "value": {"$field": "project"}}
                ]
            },
        )
        assert incompatible.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        await query(
            "CalcItem",
            [{"field": "owner", "op": "has", "value": {"$context": "current_user"}}],
            {str(visible.id)},
        )
        await query(
            "CalcItem",
            [{"field": "owner", "op": "has", "value": {"$context": "current_user"}}],
            set[str](),
            admin=True,
        )
        await query(
            "CalcItem",
            [
                {
                    "field": "name",
                    "op": "eq",
                    "value": {"$field": "project.name", "$object": "CalcProject"},
                }
            ],
            {str(visible.id)},
        )
        await query(
            "CalcItem",
            [
                {
                    "field": "createdAt",
                    "op": "eq",
                    "value": {"$context": "current_year", "timeZone": "Europe/Moscow"},
                }
            ],
            {str(visible.id), str(hidden.id)},
            admin=True,
        )
        await query(
            "CalcItem",
            [{"field": "project.name", "op": "eq", "value": "Visible"}],
            {str(visible.id), str(hidden.id)},
            admin=True,
        )
        await query(
            "CalcProject",
            [
                {
                    "field": "items.name",
                    "op": "eq",
                    "value": "Hidden",
                    "relatedGroup": True,
                }
            ],
            set(),
        )
        await query(
            "CalcProject",
            [
                {
                    "field": "items.name",
                    "op": "eq",
                    "value": "Hidden",
                    "relatedGroup": True,
                }
            ],
            {str(project.id)},
            admin=True,
        )
        for op, expected in (("in", {str(project.id)}), ("not_in", set[str]())):
            await query(
                "CalcProject",
                [
                    {
                        "field": "name",
                        "op": op,
                        "value": {"$expr": 'ref("currentRecord.values.items.name")'},
                    }
                ],
                expected,
                admin=True,
            )
        missing = await writer.create("CalcProject", {"name": "Empty"})
        await query(
            "CalcProject",
            [{"field": "items.name", "op": "is_null", "relatedGroup": True}],
            {str(missing.id)},
            admin=True,
        )
        rejected = await client.post(
            "/api/records/CalcProject/query",
            headers=case.admin_headers,
            json={"filters": [{"field": "items.name", "op": "eq", "value": "Hidden"}]},
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        await query(
            "CalcItem",
            [
                {
                    "field": "amount",
                    "op": "eq",
                    "value": {"$expr": "number(currentRecord.values.name)"},
                }
            ],
            set(),
            admin=True,
        )
        await query(
            "CalcItem",
            [
                {
                    "field": "name",
                    "op": "in",
                    "value": {
                        "$expr": '[trim(currentRecord.values.project.name), "Other"]'
                    },
                }
            ],
            {str(visible.id)},
            admin=True,
        )
        amount_expression = {"$expr": 'ref("currentRecord.values.amount") * 2 - 1'}
        await query(
            "CalcItem",
            [{"field": "amount", "op": "eq", "value": amount_expression}],
            {str(visible.id)},
            admin=True,
        )
        related_expression = {"$expr": 'trim(ref("currentRecord.values.project.name"))'}
        await query(
            "CalcItem",
            [{"field": "name", "op": "eq", "value": related_expression}],
            {str(visible.id)},
            admin=True,
        )
        response = await client.post(
            "/api/analytics/CalcItem/aggregate",
            headers=case.admin_headers,
            json={
                "aggregate": "sum",
                "field": "amount",
                "filters": [
                    {"field": "amount", "op": "eq", "value": amount_expression}
                ],
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json()["items"][0]["rows"] == 1
        same_source = {"$field": "project.name", "$object": "CalcProject"}
        await query(
            "CalcItem",
            [
                {"field": "name", "op": "eq", "value": same_source},
                {"field": "alias", "op": "eq", "value": same_source},
            ],
            {str(visible.id)},
        )
        await query(
            "CalcItem",
            [
                {
                    "logic": "or",
                    "filters": [
                        {"field": "name", "op": "eq", "value": same_source},
                        {"field": "alias", "op": "eq", "value": same_source},
                    ],
                }
            ],
            {str(visible.id)},
        )
        await query(
            "CalcProject",
            [
                {
                    "field": "name",
                    "op": "in",
                    "value": {"$field": "items.name", "$object": "CalcItem"},
                }
            ],
            {str(project.id)},
        )
        updated = await writer.update(
            "CalcProject",
            project.id,
            (
                await (await harness.container.get(RecordReader)).get(
                    "CalcProject", project.id
                )
            ).version,
            {"name": "Hidden"},
        )
        assert updated.id == project.id
        await query(
            "CalcProject",
            [
                {
                    "field": "name",
                    "op": "in",
                    "value": {"$field": "items.name", "$object": "CalcItem"},
                }
            ],
            set[str](),
        )
        await query(
            "CalcProject",
            [
                {
                    "field": "name",
                    "op": "in",
                    "value": {"$field": "items.name", "$object": "CalcItem"},
                }
            ],
            {str(project.id)},
            admin=True,
        )
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "all"),
            Permission("CalcItem", "read", "own"),
            Permission("CalcItem", "read", "denied", "name"),
        )
        denied = await client.post(
            "/api/records/CalcProject/query",
            headers=case.member_headers,
            json={
                "filters": [
                    {
                        "field": "name",
                        "op": "in",
                        "value": {"$field": "items.name", "$object": "CalcItem"},
                    }
                ]
            },
        )
        for expression in (
            "upper(currentRecord.values.name)",
            {"source": 'currentRecord.values.name . ""', "version": 2},
        ):
            expression_denied = await client.post(
                "/api/records/CalcItem/query",
                headers=case.member_headers,
                json={
                    "filters": [
                        {
                            "field": "alias",
                            "op": "eq",
                            "value": {"$expr": expression},
                        }
                    ]
                },
            )
            assert expression_denied.status_code == HTTPStatus.FORBIDDEN
        assert denied.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
