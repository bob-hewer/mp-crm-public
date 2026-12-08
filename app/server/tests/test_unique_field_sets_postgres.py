"""Unique relation tuples stay consistent across publication and record commands."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import UUID

import pytest

from mp_crm.api.auth_schemas import RecordResponse
from tests.payment_order_support import order_payment_documents
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_metadata_prototypes_postgres import publish_definitions
from tests.test_order_payments_postgres import OrderApi, add_line

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CONFIG = "/api/admin/configuration"


async def prepare(
    client: httpx.AsyncClient,
    harness: IdentityHarness,
    indexes: list[dict[str, object]] | None = None,
) -> tuple[OrderApi, RecordResponse, RecordResponse, RecordResponse]:
    csrf, actor = await login_client(client)
    client.headers["X-CSRF-Token"] = csrf
    documents = order_payment_documents("items")
    allocation = next(
        document for document in documents if document["key"] == "PaymentItem"
    )
    if indexes is not None:
        allocation["indexes"] = indexes
    await publish_definitions(harness, UUID(actor.id), documents)
    revisions: dict[str, str] = {}
    for document in documents:
        key = str(document["key"])
        metadata = await client.get(f"/api/metadata/objects/{key}")
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        revisions[key] = metadata.json()["modelRevision"]
    api = OrderApi(client, revisions)
    order = await api.create("Order", name="Field set")
    service = await api.create("Service", name="Service", price="3.00")
    line = await add_line(api, order, service, 1, 300)
    first = await api.create("Payment", order=order.id)
    second = await api.create("Payment", order=order.id)
    return api, line.record, first, second


def test_unique_payment_line_survives_racing_creates_and_inverse_writes() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api, line, first, second = await prepare(client, harness)
        body = {
            "modelRevision": api.revisions["PaymentItem"],
            "values": {"payment": first.id, "serviceItem": line.id, "amount": "1.00"},
        }
        attempts = await asyncio.gather(
            *(client.post("/api/records/PaymentItem", json=body) for _ in range(2))
        )
        assert sorted(response.status_code for response in attempts) == [
            HTTPStatus.CREATED,
            HTTPStatus.CONFLICT,
        ], [response.text for response in attempts]
        winner = next(
            response.json()["id"] for response in attempts if response.is_success
        )
        other = await api.create(
            "PaymentItem", payment=second.id, serviceItem=line.id, amount="2.00"
        )
        conflict = await api.patch(other, payment=first.id, amount="3.00")
        assert conflict.status_code == HTTPStatus.CONFLICT, conflict.text
        # The inverse editor can move an allocation from the second payment.
        inverse = await api.patch(first, paymentItems={"add": [other.id], "remove": []})
        assert inverse.status_code == HTTPStatus.CONFLICT, inverse.text
        await api.check(first, amount=100)
        await api.check(second, amount=200)
        await api.check(other, amount=200)
        assert (
            await client.get(f"/api/records/PaymentItem/{winner}")
        ).status_code == HTTPStatus.OK

    run_http_scenario(scenario, timeout=90)


def test_publishing_mixed_field_set_checks_existing_rows_and_rolls_back() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api, line, payment, _ = await prepare(client, harness, [])
        values = {
            "payment": payment.id,
            "serviceItem": line.id,
            "amount": "1.00",
            "name": "A",
        }
        first = await api.create("PaymentItem", **values)
        second = await api.create("PaymentItem", **values)
        before = (await client.get(CONFIG + "/export")).json()
        bundle = before["bundle"]
        owner = next(
            entity for entity in bundle["entities"] if entity["key"] == "PaymentItem"
        )
        owner["indexes"] = [
            {
                "key": "namedLine",
                "fields": ["payment", "serviceItem", "name"],
                "unique": True,
            }
        ]
        # The object settings editor saves one resource, whereas bundle import
        # uses the plan endpoint. Both must identify the same offending input.
        resource_request = {
            "expectedRevision": before["revision"],
            "changes": {"objects/PaymentItem/indexes.json": owner["indexes"]},
        }
        for endpoint, request in (
            ("/plan", {"bundle": bundle}),
            ("/resources", resource_request),
        ):
            invalid = await client.post(CONFIG + endpoint, json=request)
            assert invalid.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, invalid.text
            error = invalid.json()["error"]
            assert error["code"] == "UNIQUE_SET_DUPLICATE"
            assert error["severity"] == "error"
            assert error["title"] == "Validation error"
            fields = owner["indexes"][0]["fields"]
            reason = error["details"]["validationMessage"]
            assert reason == {
                "key": "uniqueSetDuplicateValues",
                "values": [", ".join(fields)],
                "row": None,
                "field": "indexes",
            }
            assert error["details"]["fields"] == fields
            assert all(key in error["message"] for key in fields)
            assert all(key in error["description"] for key in fields)
        unchanged = (await client.get(CONFIG + "/export")).json()
        assert unchanged["revision"] == before["revision"]
        assert not next(
            entity
            for entity in unchanged["bundle"]["entities"]
            if entity["key"] == "PaymentItem"
        ).get("indexes")
        await api.update(second, name="B")
        plan = await client.post(CONFIG + "/plan", json={"bundle": bundle})
        assert plan.status_code == HTTPStatus.OK, plan.text
        applied = await client.post(
            CONFIG + "/publish",
            json={
                "bundle": bundle,
                "expectedRevision": plan.json()["baseRevision"],
                "expectedSourceDigest": plan.json()["sourceDigest"],
            },
        )
        assert applied.status_code == HTTPStatus.OK, applied.text
        collision = await api.patch(second, name="A")
        assert collision.status_code == HTTPStatus.CONFLICT, collision.text
        assert (await api.read(second)).values["name"] == "B"
        assert (await api.read(first)).values["name"] == "A"

    run_http_scenario(scenario, timeout=90)


@pytest.mark.parametrize("fields", [["name", "amount"], ["payment", "serviceItem"]])
def test_unique_set_conflict_identifies_the_trash(fields: list[str]) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api, line, payment, _ = await prepare(client, harness, [])
        values = {
            "payment": payment.id,
            "serviceItem": line.id,
            "amount": "1.00",
            "name": "Same",
        }
        duplicates = [await api.create("PaymentItem", **values) for _ in range(2)]
        before = (await client.get(CONFIG + "/export")).json()
        request = {
            "expectedRevision": before["revision"],
            "changes": {
                "objects/PaymentItem/indexes.json": [
                    {"key": "duplicates", "fields": fields, "unique": True}
                ]
            },
        }
        for item, reason in zip(
            duplicates,
            ["uniqueSetDuplicateActiveAndTrash", "uniqueSetDuplicateTrash"],
            strict=True,
        ):
            current = await api.read(item)
            removed = await client.request(
                "DELETE",
                f"/api/records/PaymentItem/{item.id}",
                json={
                    "expectedVersion": current.version,
                    "modelRevision": current.model_revision,
                },
            )
            assert removed.status_code == HTTPStatus.OK, removed.text
            conflict = await client.post(CONFIG + "/resources", json=request)
            assert conflict.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, (
                conflict.text
            )
            error = conflict.json()["error"]
            assert error["code"] == "UNIQUE_SET_DUPLICATE"
            assert "trash" in error["message"]
            assert error["message"] == error["description"]
            assert error["details"] == {
                "fields": fields,
                "validationMessage": {
                    "field": "indexes",
                    "key": reason,
                    "row": None,
                    "values": [", ".join(fields)],
                },
            }

        emptied = await client.post(
            "/api/records/PaymentItem/trash/empty",
            json={"modelRevision": api.revisions["PaymentItem"]},
        )
        assert emptied.status_code == HTTPStatus.OK, emptied.text
        assert emptied.json()["purged"] == len(duplicates)
        saved = await client.post(CONFIG + "/resources", json=request)
        assert saved.status_code == HTTPStatus.OK, saved.text

    run_http_scenario(scenario, timeout=90)
