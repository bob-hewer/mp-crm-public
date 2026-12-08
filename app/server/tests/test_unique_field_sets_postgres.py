"""Unique relation tuples stay consistent across publication and record commands."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import UUID

import pytest

from mp_crm.api.auth_schemas import RecordResponse
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.payment_order_support import order_payment_documents
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    business_definition,
    permission_rules,
    permit_test_user,
    setup_access_scenario,
)
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_metadata_prototypes_postgres import publish_definitions
from tests.test_order_payments_postgres import OrderApi, add_line

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CONFIG = "/api/admin/configuration"


def assert_conflict_fields(
    response: httpx.Response, fields: list[str], key: str = "apiValidationUniqueSet"
) -> None:
    assert response.status_code == HTTPStatus.CONFLICT, response.text
    error = response.json()["error"]
    assert error["code"] == "CONFLICT"
    assert "details" in error, error
    assert error["details"]["validationMessages"] == [
        {"key": key, "field": field, "row": None, "values": []} for field in fields
    ]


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


def test_picker_excludes_matching_visible_unique_sets_before_pagination() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        fields = ["payment", "serviceItem", "name"]
        api, line, first, second = await prepare(
            client, harness, [{"key": "namedLine", "fields": fields, "unique": True}]
        )
        metadata = await client.get("/api/metadata/objects/PaymentItem")
        assert metadata.json()["uniqueFieldSets"] == [fields]
        await api.create(
            "PaymentItem",
            name="A",
            payment=first.id,
            serviceItem=line.id,
            amount="1.00",
        )
        order = await api.create("Order", name="New order")
        service = await api.create("Service", name="New service", price="3.00")
        free = await add_line(api, order, service, 1, 300)

        async def candidates(context: dict[str, object], count: int) -> list[str]:
            response = await client.post(
                "/api/relations/draft-candidates",
                json={
                    "objectKey": "PaymentItem",
                    "fieldKey": "serviceItem",
                    "relatedObject": "ServiceItem",
                    "uniqueContext": context,
                    "query": {"limit": 1},
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text
            page = response.json()
            assert page["total"] == count, page
            return [item["id"] for item in page["items"]]

        assert await candidates({"payment": first.id, "name": "A"}, 1) == [
            free.record.id
        ]
        await candidates({"payment": second.id, "name": "A"}, 2)
        await candidates({"payment": first.id, "name": "B"}, 2)
        await candidates({"payment": first.id, "name": None}, 2)
        await candidates({"payment": first.id}, 2)

    run_http_scenario(scenario, timeout=90)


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
        loser = next(response for response in attempts if not response.is_success)
        assert_conflict_fields(loser, ["payment", "serviceItem"])
        winner = next(
            response.json()["id"] for response in attempts if response.is_success
        )
        other = await api.create(
            "PaymentItem", payment=second.id, serviceItem=line.id, amount="2.00"
        )
        conflict = await api.patch(other, payment=first.id, amount="3.00")
        assert_conflict_fields(conflict, ["payment"])
        # The inverse editor rejects an allocation already attached to another payment.
        inverse = await api.patch(first, paymentItems={"add": [other.id], "remove": []})
        assert_conflict_fields(inverse, ["paymentItems"], "apiValidationUniqueRelation")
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
        assert_conflict_fields(collision, ["name"])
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
        api.revisions["PaymentItem"] = (
            await client.get("/api/metadata/objects/PaymentItem")
        ).json()["modelRevision"]
        await api.create("PaymentItem", **values)
        conflict = await client.post(
            "/api/records/PaymentItem",
            json={
                "modelRevision": api.revisions["PaymentItem"],
                "values": values,
            },
        )
        assert_conflict_fields(conflict, fields)

    run_http_scenario(scenario, timeout=90)


def test_unique_set_only_reports_submitted_readable_fields() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        document = business_definition()
        document["indexes"] = [
            {"key": "scopedName", "unique": True, "fields": ["name", "secret"]}
        ]
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(document)])
        path = f"/api/records/{BUSINESS}"
        model = f"/api/metadata/objects/{BUSINESS}"
        revision = (await client.get(model, headers=case.admin_headers)).json()[
            "modelRevision"
        ]
        ids: list[str] = []
        for name in ("First", "Second"):
            created = await client.post(
                path,
                headers=case.admin_headers,
                json={
                    "modelRevision": revision,
                    "values": {"name": name, "secret": "private value"},
                },
            )
            assert created.status_code == HTTPStatus.CREATED, created.text
            ids.append(created.json()["id"])
        await permission_rules(
            harness,
            case,
            permit_test_user(),
            permit_test_user("update"),
            permit_test_user(scope="denied", field="secret"),
        )
        await assign_test_role(harness, case)
        admin_model = await client.get(model, headers=case.admin_headers)
        member_model = await client.get(model, headers=case.member_headers)
        assert admin_model.json()["uniqueFieldSets"] == [["name", "secret"]]
        assert member_model.json()["uniqueFieldSets"] == []
        record = (
            await client.get(f"{path}/{ids[-1]}", headers=case.member_headers)
        ).json()
        assert "secret" not in record["values"]
        collision = await client.patch(
            f"{path}/{ids[-1]}",
            headers=case.member_headers,
            json={
                "modelRevision": record["modelRevision"],
                "expectedVersion": record["version"],
                "values": {"name": "First"},
            },
        )
        assert_conflict_fields(collision, ["name"])
        assert "secret" not in collision.text
        assert "private value" not in collision.text

    run_http_scenario(scenario)


def test_inverse_self_relation_attributes_deferred_conflict_to_submitted_endpoint() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, actor = await login_client(client)
        client.headers["X-CSRF-Token"] = csrf
        key = "TreeNode"
        await publish_definitions(
            harness,
            UUID(actor.id),
            [
                {
                    "formatVersion": 2,
                    "key": key,
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text"},
                        "parentNode": {"type": "relation"},
                        "children": {"type": "relation_many"},
                    },
                    "relations": {
                        "parentNode": {
                            "kind": "many_to_one",
                            "sourceField": "parentNode",
                            "target": key,
                            "targetField": "children",
                        }
                    },
                    "indexes": [
                        {
                            "key": "siblingName",
                            "fields": ["parentNode", "name"],
                            "unique": True,
                        }
                    ],
                }
            ],
        )
        revision = (await client.get(f"/api/metadata/objects/{key}")).json()[
            "modelRevision"
        ]
        api = OrderApi(client, {key: revision})
        parent = await api.create(key, name="Parent")
        first = await api.create(key, name="Same")
        other = await api.create(key, name="Same")
        conflict = await api.patch(
            parent, children={"add": [first.id, other.id], "remove": []}
        )
        assert_conflict_fields(conflict, ["children"])
        await api.update(parent, children={"add": [first.id], "remove": []})

    run_http_scenario(scenario)
