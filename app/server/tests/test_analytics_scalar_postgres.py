"""Counter aggregates reuse scalar result types, exact codecs and result ACL."""

from __future__ import annotations

import re
from decimal import Decimal
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.fields.catalogue import ALL_TYPES
from mp_crm.records.writer import RecordWriter
from tests.presentation_support import ENTITY, apply, create, document, grant, setup
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_analytics_postgres import result
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions, set_test_project

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
NON_NULL_ROWS = 2


def test_every_published_field_type_and_widget_aggregate_pair() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        source = document()
        fields = cast("dict[str, dict[str, object]]", source["fields"])
        for key, kind in {
            "number": "integer",
            "identifier": "uuid",
            "sequence": "auto_number",
            "computedText": "expression",
            "exact": "decimal",
            "body": "long_text",
            "website": "url",
            "mail": "email",
            "mails": "multi_email",
            "telephone": "phone",
            "telephones": "multi_phone",
            "doc": "rich_text",
            "recordImage": "image",
            "files": "attachments",
            "words": "string_array",
            "links": "multi_url",
            "choices": "multi_enum",
            "people": "relation_many",
        }.items():
            fields[key] = {"type": kind}
        fields["computedText"]["config"] = {
            "tags": [{"id": "prefix", "kind": "text", "text": "INV-"}],
        }
        fields["choices"]["config"] = {"options": ["a", "b"]}
        fields["recordImage"]["config"] = {"mode": "avatar"}
        cast("dict[str, object]", source["relations"])["people"] = {
            "kind": "many_to_many",
            "sourceField": "people",
            "target": "User",
        }
        await apply(harness, source)
        await create(harness, case.admin_id, "Sample", amount="0.00")
        numeric = {"integer", "decimal", "currency", "duration"}
        ordered = numeric | {
            "short_text",
            "long_text",
            "url",
            "email",
            "phone",
            "enum",
            "date",
            "datetime",
        }
        # Expression publishes the inferred type of its text template.
        ordered.add("expression")
        representatives = {
            str(definition["type"]): key for key, definition in fields.items()
        }
        assert representatives.keys() == ALL_TYPES
        for kind, key in representatives.items():
            for operation in ("count", "min", "max", "sum", "avg"):
                allowed = (
                    kind not in {"relation", "relation_many"}
                    if operation == "count"
                    else kind in ordered
                    if operation in {"min", "max"}
                    else kind in numeric
                )
                response = await client.post(
                    f"/api/analytics/{ENTITY}/aggregate",
                    headers=case.admin_headers,
                    json={"aggregate": operation, "field": key},
                )
                assert response.status_code == (
                    HTTPStatus.OK if allowed else HTTPStatus.UNPROCESSABLE_CONTENT
                ), (kind, operation, response.text)

    run_http_scenario(scenario, timeout=90)


def test_min_max_scalar_codecs_and_numeric_average_keep_exact_values() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        source = document()
        fields = cast("dict[str, object]", source["fields"])
        fields["description"] = {"type": "long_text"}
        fields["website"] = {"type": "url"}
        fields["flag"] = {"type": "boolean", "defaultValue": False}
        await apply(harness, source)
        for name, values in (
            (
                "Alpha",
                {
                    "startDate": "2026-01-01",
                    "start": "2026-01-01T03:00:00+03:00",
                    "status": "done",
                    "description": "Apple",
                    "website": "https://a.example",
                    "duration": 1,
                    "amount": "0.10",
                    "flag": True,
                },
            ),
            (
                "Zulu",
                {
                    "startDate": "2026-12-31",
                    "start": "2026-12-31T23:00:00Z",
                    "status": "todo",
                    "description": "Zebra",
                    "website": "https://z.example",
                    "duration": 2,
                    "amount": "0.20",
                },
            ),
        ):
            await create(harness, case.admin_id, name, **values)
        await create(harness, case.admin_id, "Null")
        url = f"/api/analytics/{ENTITY}/aggregate"
        for field, minimum, maximum in (
            ("name", "Alpha", "Zulu"),
            ("description", "Apple", "Zebra"),
            ("website", "https://a.example/", "https://z.example/"),
            ("status", "done", "todo"),
            ("startDate", "2026-01-01", "2026-12-31"),
            ("start", "2026-01-01T00:00:00Z", "2026-12-31T23:00:00Z"),
        ):
            for operation, expected in (("min", minimum), ("max", maximum)):
                rows = result(
                    await client.post(
                        url,
                        headers=case.admin_headers,
                        json={"aggregate": operation, "field": field},
                    )
                )
                assert rows[0]["value"] == expected
        for field, expected in (("amount", "0.15"), ("duration", "1.5")):
            rows = result(
                await client.post(
                    url,
                    headers=case.admin_headers,
                    json={"aggregate": "avg", "field": field},
                )
            )
            assert Decimal(str(rows[0]["value"])) == Decimal(expected)
            assert rows[0]["nonNull"] == NON_NULL_ROWS
        grouped = result(
            await client.post(
                url,
                headers=case.admin_headers,
                json={"aggregate": "min", "field": "start", "groupBy": "start"},
            )
        )
        assert {item["group"] for item in grouped} == {
            "2026-01-01T00:00:00Z",
            "2026-12-31T23:00:00Z",
            None,
        }
        boolean_groups = result(
            await client.post(url, headers=case.admin_headers, json={"groupBy": "flag"})
        )
        assert {item["group"] for item in boolean_groups} == {"true", "false"}
        await grant(harness, case, denied=("startDate",))
        denied = await client.post(
            url,
            headers=case.member_headers,
            json={"aggregate": "min", "field": "startDate"},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN
        invalid = await client.post(
            url, headers=case.admin_headers, json={"aggregate": "sum", "field": "name"}
        )
        assert invalid.status_code == HTTPStatus.UNPROCESSABLE_ENTITY

    run_http_scenario(scenario)


def test_materialized_lookup_uses_inferred_scalar_type_and_its_published_acl() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        documents = relation_documents()
        cast("dict[str, object]", documents[0]["fields"])["due"] = {"type": "date"}
        fields = cast("dict[str, object]", documents[1]["fields"])
        fields["projectDate"] = {
            "type": "lookup",
            "config": {"calculation": {"path": "project.due"}},
        }
        fields["liveProjectDate"] = {
            "type": "lookup",
            "storage": "virtual",
            "config": {"calculation": {"path": "project.due"}},
        }
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        for due in ("2026-02-01", "2026-11-30"):
            project = await writer.create("CalcProject", {"name": due, "due": due})
            item = await writer.create("CalcItem", {"name": due})
            await set_test_project(harness, case.admin_id, item, project)
        url = "/api/analytics/CalcItem/aggregate"
        for operation, expected in (("min", "2026-02-01"), ("max", "2026-11-30")):
            rows = result(
                await client.post(
                    url,
                    headers=case.admin_headers,
                    json={"aggregate": operation, "field": "projectDate"},
                )
            )
            assert rows[0]["value"] == expected
        virtual = await client.post(
            url,
            headers=case.admin_headers,
            json={"aggregate": "min", "field": "liveProjectDate"},
        )
        # Virtual fields have no query-filter capability, even for administrators.
        assert virtual.status_code == HTTPStatus.FORBIDDEN
        await permission_rules(
            harness,
            case,
            Permission("CalcItem", "read", "all"),
            Permission("CalcItem", "read", "denied", "projectDate"),
        )
        await assign_test_role(harness, case)
        denied = await client.post(
            url,
            headers=case.member_headers,
            json={"aggregate": "min", "field": "projectDate"},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_zero_and_tiny_averages_use_plain_exact_decimal_wire_values() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        source = document()
        cast("dict[str, object]", source["fields"])["precise"] = {"type": "decimal"}
        cast("dict[str, object]", source["fields"])["elapsed"] = {"type": "duration"}
        await apply(harness, source)
        await create(
            harness,
            case.admin_id,
            "Zero",
            amount="0.00",
            elapsed=0,
            precise="0.00000000000000000001",
        )
        await create(harness, case.admin_id, "Tiny", precise="0.00000000000000000003")
        url = f"/api/analytics/{ENTITY}/aggregate"
        for field, expected, filters in (
            ("amount", "0", [{"field": "name", "op": "eq", "value": "Zero"}]),
            ("elapsed", "0", [{"field": "name", "op": "eq", "value": "Zero"}]),
            ("precise", "0.00000000000000000002", []),
        ):
            rows = result(
                await client.post(
                    url,
                    headers=case.admin_headers,
                    json={"aggregate": "avg", "field": field, "filters": filters},
                )
            )
            value = rows[0]["value"]
            assert isinstance(value, str), (field, rows)
            assert re.fullmatch(r"-?[0-9]+(?:\.[0-9]+)?", value), value
            assert Decimal(value) == Decimal(expected)

    run_http_scenario(scenario)


def test_related_dimensions_aggregate_same_child_and_keep_target_acl() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, relation_documents())
        writer = await harness.container.get(RecordWriter)
        project = await writer.create("CalcProject", {"name": "Album"})
        for name, amount, status in (
            ("A", "3", "paid"),
            ("B", "5", "paid"),
            ("C", "7", "open"),
        ):
            item = await writer.create(
                "CalcItem", {"name": name, "amount": amount, "status": status}
            )
            await set_test_project(harness, case.admin_id, item, project)
        url = "/api/analytics/CalcProject/aggregate"
        request = {
            "aggregate": "sum",
            "field": "items.amount",
            "groupBy": "items.status",
        }
        rows = result(await client.post(url, headers=case.admin_headers, json=request))
        assert {r["group"]: Decimal(str(r["value"])) for r in rows} == {
            "open": 7,
            "paid": 8,
        }
        rows = result(
            await client.post(
                url,
                headers=case.admin_headers,
                json={"aggregate": "count", "groupBy": "items.status"},
            )
        )
        assert {r["group"]: r["value"] for r in rows} == {"open": "1", "paid": "1"}
        rows = result(
            await client.post(
                "/api/analytics/CalcItem/aggregate",
                headers=case.admin_headers,
                json={"aggregate": "sum", "field": "amount", "groupBy": "project.name"},
            )
        )
        assert rows[0]["group"] == "Album"
        assert Decimal(str(rows[0]["value"])) == Decimal(15)
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "all"),
            Permission("CalcItem", "read", "all"),
            Permission("CalcItem", "read", "denied", "amount"),
        )
        await assign_test_role(harness, case)
        denied = await client.post(url, headers=case.member_headers, json=request)
        assert denied.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
