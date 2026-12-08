"""Unsaved calculations share canonical arithmetic, dependency ACL and revisions."""

from __future__ import annotations

from decimal import Decimal
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.core.access.models import Permission
from mp_crm.orm.calculations.runtime import CalculationRuntime
from mp_crm.orm.execution.tables import audit, events, jobs
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    replay_key,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_metadata import relation_documents, scalar_document
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_order_payments_postgres import install

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def execution_counts(harness: IdentityHarness) -> tuple[int, ...]:
    async with harness.database.engine.connect() as connection:
        return tuple(
            [
                int(
                    (
                        await connection.execute(
                            select(func.count()).select_from(table)
                        )
                    ).scalar_one()
                )
                for table in (audit, events, jobs)
            ]
        )


@pytest.mark.parametrize("storage", ["column", "virtual"])
def test_scalar_preview_exact_create_update_and_revision_fences(storage: str) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        source = scalar_document({"enabled": True, "expression": "quantity * price"})
        fields = cast("dict[str, dict[str, object]]", source["fields"])
        fields["total"]["storage"] = storage
        await apply_test_definitions(harness, [source])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 3, "price": "0.10"}
        )
        url = f"/api/records/CalcScalar/{row.id}"
        saved = (await client.get(url)).json()
        metadata = await client.get(
            "/api/metadata/objects/CalcScalar", headers=case.admin_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        total = next(
            item for item in metadata.json()["fields"] if item["key"] == "total"
        )
        assert total["previewInputs"] == ["price", "quantity"]
        payload = {
            "recordId": str(row.id),
            "expectedVersion": saved["version"],
            "modelRevision": saved["modelRevision"],
            "values": {"quantity": 7},
        }
        before = await execution_counts(harness)
        with patch.object(
            CalculationRuntime,
            "read",
            AsyncMock(side_effect=AssertionError("obsolete evaluation")),
        ):
            response = await client.post(
                "/api/records/CalcScalar/preview",
                headers=case.admin_headers,
                json=payload,
            )
        assert response.status_code == HTTPStatus.OK, response.text
        assert Decimal(response.json()["values"]["total"]) == Decimal("0.70")
        created = await client.post(
            "/api/records/CalcScalar/preview",
            headers=case.admin_headers,
            json={
                "modelRevision": saved["modelRevision"],
                "values": {"quantity": 3, "price": "0.10"},
            },
        )
        assert created.status_code == HTTPStatus.OK, created.text
        assert Decimal(created.json()["values"]["total"]) == Decimal("0.30")
        for override, status in (
            ({"expectedVersion": saved["version"] + 1}, HTTPStatus.CONFLICT),
            ({"modelRevision": "0" * 64}, HTTPStatus.CONFLICT),
            ({"values": {"total": "99"}}, HTTPStatus.FORBIDDEN),
        ):
            rejected = await client.post(
                "/api/records/CalcScalar/preview",
                headers=case.admin_headers,
                json={**payload, **override},
            )
            assert rejected.status_code == status, rejected.text
        no_csrf = await client.post("/api/records/CalcScalar/preview", json=payload)
        assert no_csrf.status_code == HTTPStatus.FORBIDDEN
        assert await execution_counts(harness) == before
        # The ordinary GET is observed and itself adds record.read to the journal.
        assert (await client.get(url)).json() == saved

    run_http_scenario(scenario)


def test_draft_record_uuid_is_used_in_preview_create_query_and_retry() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        source = scalar_document()
        fields = cast("dict[str, dict[str, object]]", source["fields"])
        fields["identityCopy"] = {
            "type": "short_text",
            "storage": "virtual",
            "formula": {"enabled": True, "expression": "recordId"},
        }
        await apply_test_definitions(harness, [source])
        url = "/api/records/CalcScalar"
        metadata = await client.get("/api/metadata/objects/CalcScalar")
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        draft_id = str(uuid4())
        payload = {
            "modelRevision": metadata.json()["modelRevision"],
            "values": {"name": "Draft UUID"},
        }
        before = await execution_counts(harness)
        preview = await client.post(
            f"{url}/preview",
            headers=case.admin_headers,
            json={**payload, "draftRecordId": draft_id},
        )
        assert preview.status_code == HTTPStatus.OK, preview.text
        assert preview.json()["values"]["identityCopy"] == draft_id
        assert await execution_counts(harness) == before

        mixed = await client.post(
            f"{url}/preview",
            headers=case.admin_headers,
            json={**payload, "draftRecordId": draft_id, "recordId": draft_id},
        )
        assert mixed.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, mixed.text

        headers = case.admin_headers | {"Idempotency-Key": replay_key("draft-identity")}
        create = {**payload, "recordId": draft_id}
        response = await client.post(url, headers=headers, json=create)
        assert response.status_code == HTTPStatus.CREATED, response.text
        row = response.json()
        assert row["id"] == draft_id
        assert row["recordId"] == draft_id
        assert row["values"]["identityCopy"] == draft_id
        assert "recordId" not in row["values"]

        replay = await client.post(url, headers=headers, json=create)
        assert replay.status_code == HTTPStatus.CREATED, replay.text
        assert replay.json()["id"] == draft_id
        changed = await client.post(
            url, headers=headers, json={**create, "recordId": str(uuid4())}
        )
        assert changed.status_code == HTTPStatus.CONFLICT, changed.text
        duplicate = await client.post(url, headers=case.admin_headers, json=create)
        assert duplicate.status_code == HTTPStatus.CONFLICT, duplicate.text

        patch_response = await client.patch(
            f"{url}/{draft_id}",
            headers=case.admin_headers,
            json={
                **payload,
                "expectedVersion": row["version"],
                "values": {"recordId": str(uuid4())},
            },
        )
        assert patch_response.status_code == HTTPStatus.FORBIDDEN, patch_response.text

        filtered = await client.post(
            f"{url}/query",
            headers=case.admin_headers,
            json={"filters": [{"field": "recordId", "op": "eq", "value": draft_id}]},
        )
        assert filtered.status_code == HTTPStatus.OK, filtered.text
        assert [item["recordId"] for item in filtered.json()["items"]] == [draft_id]

    run_http_scenario(scenario)


def test_saved_expression_exposes_the_result_without_its_copied_inputs() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        source = scalar_document()
        fields = cast("dict[str, dict[str, object]]", source["fields"])
        fields["secret"] = {"type": "integer"}
        fields["statusCode"] = {
            "type": "expression",
            "config": {
                "source": "IF([@secret]>0;[@quantity];0)",
                "tags": [
                    {"id": "secret", "kind": "field", "path": "secret"},
                    {
                        "id": "quantity",
                        "kind": "field",
                        "path": "quantity",
                        "mode": "sync",
                    },
                ],
            },
        }
        await apply_test_definitions(harness, [source])
        writer = await harness.container.get(RecordWriter)
        quantity, changed = 3, 8
        record = await writer.create(
            "CalcScalar", {"name": "A", "secret": 9876543, "quantity": quantity}
        )
        await permission_rules(
            harness,
            case,
            Permission("CalcScalar", "read", "all"),
            Permission("CalcScalar", "update", "all"),
            Permission("CalcScalar", "read", "denied", "secret"),
        )
        await assign_test_role(harness, case)
        url = f"/api/records/CalcScalar/{record.id}"
        admin = await client.get(url, headers=case.admin_headers)
        member = await client.get(url, headers=case.member_headers)
        assert admin.status_code == member.status_code == HTTPStatus.OK
        assert (
            admin.json()["values"]["statusCode"]
            == member.json()["values"]["statusCode"]
        )
        assert Decimal(member.json()["values"]["statusCode"]) == quantity
        assert "secret" not in member.json()["values"]
        assert "expressionCopies" not in member.json()
        assert "9876543" not in member.text
        preview = await client.post(
            "/api/records/CalcScalar/preview",
            headers=case.member_headers,
            json={
                "recordId": str(record.id),
                "expectedVersion": record.version,
                "modelRevision": member.json()["modelRevision"],
                "values": {"quantity": changed},
            },
        )
        assert preview.status_code == HTTPStatus.OK, preview.text
        assert Decimal(preview.json()["values"]["statusCode"]) == changed
        assert "9876543" not in preview.text

    run_http_scenario(scenario)


def test_relation_preview_is_readonly_and_authorizes_results_independently() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, relation_documents())
        writer = await harness.container.get(RecordWriter)
        project = await writer.create("CalcProject", {"name": "P"})
        a = await writer.create(
            "CalcItem", {"name": "A", "amount": "0.10", "status": "paid"}
        )
        b = await writer.create(
            "CalcItem", {"name": "B", "amount": "0.20", "status": "open"}
        )
        await set_test_project(harness, case.admin_id, a, project)
        await set_test_project(harness, case.admin_id, b, project)
        url = f"/api/records/CalcProject/{project.id}"
        saved = (await client.get(url)).json()
        before = await execution_counts(harness)
        payload = {
            "recordId": str(project.id),
            "expectedVersion": saved["version"],
            "modelRevision": saved["modelRevision"],
        }
        response = await client.post(
            "/api/records/CalcProject/preview",
            headers=case.admin_headers,
            json={**payload, "values": {"items": [str(a.id)]}},
        )
        assert response.status_code == HTTPStatus.OK, response.text
        values = response.json()["values"]
        assert Decimal(values["total"]) == Decimal("0.10")
        assert values["count"] == 1
        assert values["names"] == ["A"]
        empty = await client.post(
            "/api/records/CalcProject/preview",
            headers=case.admin_headers,
            json={**payload, "values": {"items": []}},
        )
        assert empty.status_code == HTTPStatus.OK, empty.text
        assert empty.json()["values"]["count"] == 0
        assert empty.json()["values"]["names"] == []
        assert await execution_counts(harness) == before
        # The ordinary GET is observed and itself adds record.read to the journal.
        assert (await client.get(url)).json() == saved
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "all"),
            Permission("CalcProject", "update", "all"),
            Permission("CalcProject", "relate", "all"),
            Permission("CalcItem", "read", "all"),
            Permission("CalcItem", "read", "denied", "amount"),
        )
        await assign_test_role(harness, case)
        member = await client.post(
            "/api/records/CalcProject/preview",
            headers=case.member_headers,
            json={**payload, "values": {"items": [str(a.id)]}},
        )
        assert member.status_code == HTTPStatus.OK, member.text
        assert member.json()["values"]["total"] == "0.10"
        assert member.json()["values"]["paidTotal"] == "0.10"
        assert member.json()["values"]["count"] == 1
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "all"),
            Permission("CalcProject", "update", "all"),
            Permission("CalcProject", "relate", "all"),
        )
        denied = await client.post(
            "/api/records/CalcProject/preview",
            headers=case.member_headers,
            json={**payload, "values": {"items": [str(a.id)]}},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        hidden = await client.post(
            "/api/records/CalcProject/preview",
            headers=case.member_headers,
            json={**payload, "values": {"name": "Draft"}},
        )
        assert hidden.status_code == HTTPStatus.OK, hidden.text
        assert hidden.json()["values"] == {
            "total": "0.30",
            "paidTotal": "0.10",
            "count": 2,
            "names": saved["values"]["names"],
        }

    run_http_scenario(scenario)


def test_preview_rollup_reads_allocations_of_an_unsaved_payment() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api = await install(client, harness, "items")
        order = await api.create("Order", name="Preview order")
        service = await api.create("Service", name="Preview service", price="10.00")
        lines = [
            await api.create(
                "ServiceItem", name=name, service=service.id, order=order.id, quantity=5
            )
            for name in ("First", "Second")
        ]
        parent = str(uuid4())
        children = [
            {
                "fieldKey": "paymentItems",
                "objectKey": "PaymentItem",
                "recordId": str(uuid4()),
                "modelRevision": api.revisions["PaymentItem"],
                "values": {"payment": parent, "serviceItem": line.id, "amount": amount},
            }
            for line, amount in zip(lines, ("4.12", "9.81"), strict=True)
        ]
        before = await execution_counts(harness)
        response = await client.post(
            "/api/records/Payment/preview",
            json={
                "draftRecordId": parent,
                "modelRevision": api.revisions["Payment"],
                "values": {
                    "name": "Preview payment",
                    "order": order.id,
                    "paymentItems": [child["recordId"] for child in children],
                },
                "relatedDrafts": children,
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert Decimal(response.json()["values"]["amount"]) == Decimal("13.93")
        assert await execution_counts(harness) == before
        for key, identifier in [
            ("Payment", parent),
            *(("PaymentItem", child["recordId"]) for child in children),
        ]:
            result = await client.get(f"/api/records/{key}/{identifier}")
            assert result.status_code == HTTPStatus.NOT_FOUND

    run_http_scenario(scenario)
