"""Publish five CRM entities and exercise their payments through authenticated HTTP."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from http import HTTPStatus
from typing import TYPE_CHECKING, Literal
from uuid import UUID, uuid4

import pytest

from mp_crm.api.auth_schemas import RecordResponse
from tests.payment_order_support import order_payment_documents
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_metadata_prototypes_postgres import publish_definitions

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
PRICES = (1995, 6010, 1, 10, 99, 100, 999, 3125, 12345, 8700)


def money(cents: int) -> Decimal:
    return Decimal(cents).scaleb(-2)


@dataclass
class OrderApi:
    client: httpx.AsyncClient
    revisions: dict[str, str]

    async def create(self, key: str, **values: object) -> RecordResponse:
        response = await self.client.post(
            f"/api/records/{key}",
            json={"modelRevision": self.revisions[key], "values": values},
        )
        assert response.status_code == HTTPStatus.CREATED, (key, values, response.text)
        return RecordResponse.model_validate(response.json())

    async def read(self, record: RecordResponse) -> RecordResponse:
        response = await self.client.get(
            f"/api/records/{record.object_key}/{record.id}"
        )
        assert response.status_code == HTTPStatus.OK, response.text
        return RecordResponse.model_validate(response.json())

    async def patch(self, record: RecordResponse, **values: object) -> httpx.Response:
        current = await self.read(record)
        return await self.client.patch(
            f"/api/records/{current.object_key}/{current.id}",
            json={
                "expectedVersion": current.version,
                "modelRevision": current.model_revision,
                "values": values,
            },
        )

    async def update(self, record: RecordResponse, **values: object) -> None:
        response = await self.patch(record, **values)
        assert response.status_code == HTTPStatus.OK, (record.object_key, response.text)

    async def check(self, record: RecordResponse, **expected_cents: int) -> None:
        current = await self.read(record)
        for key, cents in expected_cents.items():
            value = current.values[key]
            assert isinstance(value, (str, int, float)), (record.object_key, key, value)
            assert Decimal(str(value)) == money(cents), (
                record.object_key,
                record.id,
                key,
                value,
                money(cents),
            )


async def install(
    client: httpx.AsyncClient,
    harness: IdentityHarness,
    variant: Literal["items", "payments"],
) -> OrderApi:
    csrf, actor = await login_client(client)
    client.headers["X-CSRF-Token"] = csrf
    documents = order_payment_documents(variant)
    await publish_definitions(harness, UUID(actor.id), documents)
    revisions: dict[str, str] = {}
    for document in documents:
        key = str(document["key"])
        metadata = await client.get(f"/api/metadata/objects/{key}")
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        revisions[key] = metadata.json()["modelRevision"]
    return OrderApi(client, revisions)


@dataclass
class OrderLine:
    record: RecordResponse
    price: int
    quantity: int
    paid: int = 0

    @property
    def amount(self) -> int:
        return self.price * self.quantity


async def check_balances(
    api: OrderApi, orders: list[RecordResponse], lines: list[list[OrderLine]]
) -> None:
    for order, items in zip(orders, lines, strict=True):
        amount = sum(line.amount for line in items)
        paid = sum(line.paid for line in items)
        await api.check(order, amount=amount, paidAmount=paid, dueAmount=amount - paid)
        for line in items:
            await api.check(
                line.record,
                unitPrice=line.price,
                amount=line.amount,
                paidAmount=line.paid,
                dueAmount=line.amount - line.paid,
            )


async def add_line(
    api: OrderApi,
    order: RecordResponse,
    service: RecordResponse,
    quantity: int,
    price: int,
) -> OrderLine:
    record = await api.create(
        "ServiceItem",
        name=f"Line for {service.values['name']}",
        order=order.id,
        service=service.id,
        quantity=quantity,
    )
    return OrderLine(record, price, quantity)


async def allocate(
    api: OrderApi, payment: RecordResponse, line: OrderLine, cents: int
) -> RecordResponse:
    row = await api.create(
        "PaymentItem",
        payment=payment.id,
        serviceItem=line.record.id,
        amount=str(money(cents)),
    )
    await api.check(row, serviceItemDue=line.amount - line.paid, amount=cents)
    return row


@pytest.mark.parametrize("variant", ["items", "payments"])
def test_order_balance_follows_completed_allocations(
    variant: Literal["items", "payments"],
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api = await install(client, harness, variant)
        services = [
            await api.create(
                "Service", name=f"Service {index}", price=str(money(price))
            )
            for index, price in enumerate(PRICES)
        ]
        orders = [
            await api.create("Order", name=name)
            for name in ("First", "Second", "Third")
        ]
        lines: list[list[OrderLine]] = [[], [], []]
        await check_balances(api, orders, lines)
        compositions = [
            [(0, 2), (1, 1)],
            [(0, 3), (2, 7), (3, 5), (4, 3), (5, 1)],
            [(6, 2), (7, 3), (8, 1), (9, 7)],
        ]
        for order, items, composition in zip(orders, lines, compositions, strict=True):
            for index, quantity in composition:
                items.append(
                    await add_line(api, order, services[index], quantity, PRICES[index])
                )
        await check_balances(api, orders, lines)

        # Existing orders retain their captured prices. Even within an existing
        # order, a newly added line gets the catalogue price at its own creation.
        await api.update(services[0], price="21.10")
        await check_balances(api, orders, lines)
        lines[1].append(await add_line(api, orders[1], services[0], 2, 2110))
        await check_balances(api, orders, lines)

        first, second = lines[0]
        payment = await api.create("Payment", order=orders[0].id, status="draft")
        await api.check(payment, amount=0)
        first_allocation = await allocate(api, payment, first, 1000)
        await allocate(api, payment, second, 2000)
        await api.check(payment, amount=3000)
        await check_balances(api, orders, lines)
        await api.update(payment, status="pending")
        await api.check(payment, amount=3000)
        await check_balances(api, orders, lines)
        await api.update(payment, status="completed")
        first.paid, second.paid = 1000, 2000
        await check_balances(api, orders, lines)
        await api.check(first_allocation, serviceItemDue=3990, amount=1000)

        final = await api.create("Payment", order=orders[0].id, status="draft")
        await allocate(api, final, first, 2990)
        await allocate(api, final, second, 4010)
        await api.check(final, amount=7000)
        await check_balances(api, orders, lines)
        await api.update(final, status="completed")
        first.paid, second.paid = 3990, 6010
        await check_balances(api, orders, lines)
        await api.check(payment, amount=3000)
        await api.check(final, amount=7000)

    run_http_scenario(scenario, timeout=180)


def test_service_cannot_be_replaced_after_capture() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api = await install(client, harness, "items")
        order = await api.create("Order", name="Order")
        original = await api.create("Service", name="Original", price="3.15")
        replacement = await api.create("Service", name="Replacement", price="9.00")
        line = await add_line(api, order, original, 2, 315)
        denied = await api.patch(line.record, service=replacement.id)
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        await api.check(line.record, unitPrice=315, amount=630)

    run_http_scenario(scenario, timeout=90)


def test_allocation_cannot_exceed_its_captured_due() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api = await install(client, harness, "items")
        order = await api.create("Order", name="Order")
        service = await api.create("Service", name="Service", price="3.15")
        line = await add_line(api, order, service, 2, 315)
        payment = await api.create("Payment", order=order.id, status="draft")
        allocation = await allocate(api, payment, line, 630)
        # When dynamic validation supports related operands, remove the
        # serviceItemDue snapshot and validate against serviceItem.dueAmount.
        rejected = await api.patch(allocation, amount="6.31")
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, rejected.text
        await api.check(allocation, amount=630, serviceItemDue=630)
        await api.check(payment, amount=630)

    run_http_scenario(scenario, timeout=90)


def test_stale_payment_drafts_expose_overpayment_without_a_negative_due() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api = await install(client, harness, "items")
        order = await api.create("Order", name="Two independently valid drafts")
        service = await api.create("Service", name="Service", price="100.00")
        line = await add_line(api, order, service, 1, 10000)
        first = await api.create("Payment", order=order.id, status="draft")
        second = await api.create("Payment", order=order.id, status="draft")
        first_row = await allocate(api, first, line, 6000)
        second_row = await allocate(api, second, line, 6000)
        await api.update(first, status="completed")
        await api.check(line.record, dueAmount=4000)
        await api.update(second, status="completed")
        await api.check(first_row, serviceItemDue=10000)
        await api.check(second_row, serviceItemDue=10000)
        # Compare stored balances independently: an overpayment must be
        # observable in paidAmount without presenting a negative amount due.
        await api.check(order, amount=10000, paidAmount=12000)
        await api.check(line.record, amount=10000, paidAmount=12000)
        balances = {
            record.object_key: (await api.read(record)).values["dueAmount"]
            for record in (line.record, order)
        }
        assert {key: Decimal(str(value)) for key, value in balances.items()} == {
            "ServiceItem": money(0),
            "Order": money(0),
        }

    run_http_scenario(scenario, timeout=90)


def test_payment_draft_keeps_sequence_and_year_when_another_draft_opens() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        api = await install(client, harness, "items")
        order = await api.create("Order", name="January services")
        revision = api.revisions["Payment"]
        url = "/api/records/Payment"
        draft, other = str(uuid4()), str(uuid4())

        async def reserve(identity: str) -> str:
            result = await client.post(
                f"{url}/generated-draft",
                json={"recordId": identity, "modelRevision": revision},
            )
            assert result.status_code == HTTPStatus.OK, result.text
            return str(result.json()["expressionNumbers"]["number"])

        serial = await reserve(draft)
        assert await reserve(other) != serial
        assert await reserve(draft) == serial
        values = {
            "name": "Payment draft",
            "status": "draft",
            "order": str(order.id),
        }
        previews: list[str] = []
        for name in ("Payment draft", "Edited payment"):
            values["name"] = name
            result = await client.post(
                f"{url}/preview",
                json={
                    "draftRecordId": draft,
                    "modelRevision": revision,
                    "values": values,
                },
            )
            assert result.status_code == HTTPStatus.OK, result.text
            previews.append(result.json()["values"]["number"])
        saved = await client.post(
            url,
            json={"recordId": draft, "modelRevision": revision, "values": values},
        )
        assert saved.status_code == HTTPStatus.CREATED, saved.text
        record = saved.json()
        expected = f"{int(serial):06d}-{record['createdAt'][:4]}"
        assert record["id"] == draft
        assert record["values"]["name"] == "Edited payment"
        assert previews == [expected, expected]
        assert record["values"]["number"] == expected
        reloaded = await client.get(f"{url}/{draft}")
        assert reloaded.status_code == HTTPStatus.OK, reloaded.text
        assert reloaded.json()["values"]["number"] == expected

    run_http_scenario(scenario, timeout=90)
