"""Deferred end-to-end dependency-ACL and calculation metadata checks."""

from __future__ import annotations

import json
from decimal import Decimal
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import UUID

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.records.definitions import parse_definition
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_metadata import relation_documents, scalar_document
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_identity_postgres import password_value

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_formula_http_result_readonly_and_query_guards() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(
            harness,
            [scalar_document({"enabled": True, "expression": "quantity * price"})],
        )
        await permission_rules(
            harness,
            case,
            Permission("CalcScalar", "read", "all"),
            Permission("CalcScalar", "create", "all"),
            Permission("CalcScalar", "update", "all"),
        )
        await assign_test_role(harness, case)
        metadata = await client.get(
            "/api/metadata/objects/CalcScalar", headers=case.member_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        made = await client.post(
            "/api/records/CalcScalar",
            headers=case.member_headers,
            json={
                "modelRevision": metadata.json()["modelRevision"],
                "values": {"name": "A", "quantity": 3, "price": "2.50"},
            },
        )
        assert made.status_code == HTTPStatus.CREATED, made.text
        row = made.json()
        assert Decimal(row["values"]["total"]) == Decimal("7.50")
        forged = await client.patch(
            f"/api/records/CalcScalar/{row['id']}",
            headers=case.member_headers,
            json={
                "expectedVersion": row["version"],
                "modelRevision": row["modelRevision"],
                "values": {"total": "99"},
            },
        )
        assert forged.status_code == HTTPStatus.FORBIDDEN, forged.text
        for payload in (
            {"filters": [{"field": "total", "op": "is_null"}]},
            {"sortField": "total"},
        ):
            queried = await client.post(
                "/api/records/CalcScalar/query",
                headers=case.member_headers,
                json=payload,
            )
            assert queried.status_code == HTTPStatus.OK, queried.text
            assert queried.json()["total"] == (0 if "filters" in payload else 1)
        metadata = await client.get(
            "/api/metadata/objects/CalcScalar", headers=case.member_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        total = next(
            field for field in metadata.json()["fields"] if field["key"] == "total"
        )
        assert total["computed"] is True
        assert total["writable"] is False
        assert total["editability"] == "read_only"
        assert total["configuredEditability"] == "api_only"
        assert "gte" in total["filterOperators"]
        assert total["sortable"] is True
        assert "total" not in metadata.json()["valuesSchemas"]["patch"]["properties"]

    run_http_scenario(scenario)


def test_hidden_dependency_preserves_independently_readable_output() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(
            harness,
            [scalar_document({"enabled": True, "expression": "quantity * price"})],
        )
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 3, "price": "7"}
        )
        await permission_rules(
            harness,
            case,
            Permission("CalcScalar", "read", "all"),
            Permission("CalcScalar", "read", "denied", "price"),
        )
        await assign_test_role(harness, case)
        response = await client.get(
            f"/api/records/CalcScalar/{row.id}", headers=case.member_headers
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert "price" not in response.json()["values"]
        assert Decimal(response.json()["values"]["total"]) == Decimal(21)
        metadata = await client.get(
            "/api/metadata/objects/CalcScalar", headers=case.member_headers
        )
        keys = {field["key"] for field in metadata.json()["fields"]}
        assert "price" not in keys
        assert "total" in keys
        assert "total" in metadata.json()["valuesSchemas"]["read"]["properties"]
        for endpoint in ("query", "count"):
            denied = await client.post(
                f"/api/records/CalcScalar/{endpoint}",
                headers=case.member_headers,
                json={"filters": [{"field": "total", "op": "is_null"}]},
            )
            assert denied.status_code == HTTPStatus.OK, denied.text
        await permission_rules(
            harness,
            case,
            Permission("CalcScalar", "read", "all"),
            Permission("CalcScalar", "read", "denied", "total"),
        )
        hidden = await client.get(
            f"/api/records/CalcScalar/{row.id}", headers=case.member_headers
        )
        assert "total" not in hidden.json()["values"]
        admin = await client.get(f"/api/records/CalcScalar/{row.id}")
        assert Decimal(admin.json()["values"]["total"]) == Decimal(21)

    run_http_scenario(scenario)


def test_inaccessible_related_row_never_returns_a_partial_aggregate() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, relation_documents(owner=True))
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        people = await harness.container.get(UserAdministration)
        outsider = await people.create(
            case.admin_id,
            email="outsider@example.com",
            display_name="Other",
            password=password_value(),
        )
        project = await writer.create("CalcProject", {"name": "P"})
        a = await writer.create(
            "CalcItem", {"name": "Visible", "amount": "10", "status": "paid"}
        )
        b = await writer.create(
            "CalcItem", {"name": "Hidden", "amount": "20", "status": "open"}
        )
        relations = await harness.container.get(AuthorizedRelations)
        for row, owner in ((a, case.member_id), (b, outsider.id)):
            current = await set_test_project(harness, case.admin_id, row, project)
            await relations.mutate(
                case.admin_id,
                RelationRequest(
                    RelationAddress(
                        "CalcItem",
                        "owner",
                        RecordReference("CalcItem", row.id),
                        reverse=False,
                    ),
                    current.version,
                    current.model_revision,
                    "set",
                    RecordReference("User", owner),
                ),
            )
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "all"),
            Permission("CalcItem", "read", "own"),
        )
        await assign_test_role(harness, case)
        response = await client.get(
            f"/api/records/CalcProject/{project.id}", headers=case.member_headers
        )
        assert response.status_code == HTTPStatus.OK, response.text
        values = response.json()["values"]
        assert values["name"] == "P"
        for field in ("total", "paidTotal", "names", "count"):
            assert field in values
        # The output includes all sources and has independent authorization.
        canonical = await reader.get("CalcProject", project.id)
        assert canonical.values["total"] == Decimal(30)
        metadata = await client.get(
            "/api/metadata/objects/CalcProject", headers=case.member_headers
        )
        total = next(
            field for field in metadata.json()["fields"] if field["key"] == "total"
        )
        assert "gte" in total["filterOperators"]
        assert total["sortable"] is True
        denied_count = await client.post(
            "/api/records/CalcProject/count",
            headers=case.member_headers,
            json={"filters": [{"field": "total", "op": "is_not_null"}]},
        )
        assert denied_count.status_code == HTTPStatus.OK, denied_count.text
        for query in (
            {"filters": [{"field": "total", "op": "gte", "value": "0"}]},
            {"sortField": "total"},
        ):
            denied = await client.post(
                "/api/records/CalcProject/query",
                headers=case.member_headers,
                json=query,
            )
            assert denied.status_code == HTTPStatus.OK, denied.text
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "all"),
            Permission("CalcItem", "read", "all"),
        )
        response = await client.get(
            f"/api/records/CalcProject/{project.id}", headers=case.member_headers
        )
        assert Decimal(response.json()["values"]["total"]) == Decimal(30)
        assert Decimal(response.json()["values"]["paidTotal"]) == Decimal(10)
        queried = await client.post(
            "/api/records/CalcProject/query",
            headers=case.member_headers,
            json={
                "filters": [{"field": "total", "op": "gte", "value": "30"}],
                "sortField": "total",
            },
        )
        assert queried.status_code == HTTPStatus.OK, queried.text
        assert queried.json()["total"] == 1
        virtual = await client.post(
            "/api/records/CalcProject/query",
            headers=case.member_headers,
            json={"sortField": "paidTotal"},
        )
        assert virtual.status_code == HTTPStatus.FORBIDDEN, virtual.text

    run_http_scenario(scenario)


def test_auth_self_profile_keeps_local_calculation_without_global_user_read_grant() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        async with harness.database.engine.begin() as connection:
            registry = await harness.container.get(Registry)
            user = await registry.get(connection, "User")
            source = json.loads(user.snapshot)
            source["fields"]["upperDisplay"] = {
                "type": "short_text",
                "storage": "virtual",
                "formula": {"enabled": True, "expression": "upper(displayName)"},
            }
            await (await harness.container.get(SchemaApplier)).apply_definitions(
                connection, [parse_definition(source)]
            )
        response = await client.get("/api/auth/me", headers=case.member_headers)
        assert response.status_code == HTTPStatus.OK, response.text
        assert UUID(response.json()["id"]) == case.member_id
        assert response.json()["values"]["upperDisplay"] == "MEMBER"
        assert (
            await client.get("/api/iam/users", headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
