"""Typed forward paths and concrete inverse paths share native recalculation."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from mp_crm.records.reader import RecordReader
from tests.test_identity_postgres import run_identity_scenario
from tests.test_polymorphic_relation_runtime import mapping, runtime_documents
from tests.test_polymorphic_runtime_postgres import publish_runtime, typed

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
INITIAL_AMOUNT = 3
ORDER_AMOUNT = 7
INITIAL_FORMULA = 8
UPDATED_AMOUNT = 9
UPDATED_ORDER_AMOUNT = 10
UPDATED_FORMULA = 11


def calculation_documents(*, many: bool = False) -> list[dict[str, object]]:
    documents = runtime_documents(many=many)
    source = mapping(documents[0]["fields"])
    source["orderName"] = {
        "type": "lookup",
        "config": {"calculation": {"path": "link.PolyOrder.name"}},
    }
    source["copiedName"] = {
        "type": "lookup",
        "config": {
            "calculation": {
                "path": "link.PolyOrder.name",
                "mode": "copy_on_relation_change",
            }
        },
    }
    if many:
        source["orderCount"] = {
            "type": "rollup",
            "config": {"calculation": {"path": "link.PolyOrder", "aggregate": "count"}},
        }
        source["orderAmount"] = {
            "type": "rollup",
            "config": {
                "calculation": {"path": "link.PolyOrder.amount", "aggregate": "sum"}
            },
        }
    else:
        source["orderAmount"] = {
            "type": "integer",
            "formula": {
                "enabled": True,
                "expression": "(link.PolyOrder.amount ?? 0) + 1",
            },
        }
    for document, field in ((documents[1], "items"), (documents[2], "services")):
        fields = mapping(document["fields"])
        fields["total"] = {
            "type": "rollup",
            "config": {"calculation": {"path": f"{field}.amount", "aggregate": "sum"}},
        }
        fields["count"] = {
            "type": "rollup",
            "config": {"calculation": {"path": field, "aggregate": "count"}},
        }
        fields["names"] = {
            "type": "lookup",
            "config": {"calculation": {"path": f"{field}.name"}},
        }
    return documents


def test_typed_to_one_formulas_lookup_modes_and_inverse_rollups_follow_moves() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await publish_runtime(harness, calculation_documents())
        order = await case.create("PolyOrder", name="Order", amount=7)
        contact = await case.create("PolyContact", name="Contact", amount=40)
        item = await case.create("PolyItem", name="Item", amount=3, link=typed(contact))
        reader = await harness.container.get(RecordReader)
        assert item.values["orderName"] is None
        assert item.values["orderAmount"] == 1
        assert (await reader.get("PolyContact", contact.id)).values[
            "total"
        ] == INITIAL_AMOUNT

        await case.update(item, link=typed(order))
        current = await reader.get("PolyItem", item.id)
        assert current.values["orderName"] == "Order"
        assert current.values["copiedName"] == "Order"
        assert current.values["orderAmount"] == INITIAL_FORMULA
        assert (await reader.get("PolyContact", contact.id)).values["count"] == 0
        projected = await reader.get("PolyOrder", order.id)
        assert projected.values["total"] == INITIAL_AMOUNT
        assert projected.values["count"] == 1
        assert projected.values["names"] == ("Item",)

        await case.update(order, name="Renamed", amount=10)
        current = await reader.get("PolyItem", item.id)
        assert current.values["orderName"] == "Renamed"
        assert current.values["orderAmount"] == UPDATED_FORMULA
        assert current.values["copiedName"] == "Order"
        await case.update(item, amount=9)
        assert (await reader.get("PolyOrder", order.id)).values[
            "total"
        ] == UPDATED_AMOUNT

        await case.update(order, items=[])
        assert (await reader.get("PolyOrder", order.id)).values["count"] == 0
        assert (await reader.get("PolyItem", item.id)).values["orderName"] is None
        await case.update(order, items=[str(item.id)])
        assert (await reader.get("PolyItem", item.id)).values["copiedName"] == "Renamed"
        assert (await reader.get("PolyOrder", order.id)).values[
            "total"
        ] == UPDATED_AMOUNT

    run_identity_scenario(scenario, timeout=90)


def test_typed_many_counts_and_rollups_exclude_other_target_types() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await publish_runtime(harness, calculation_documents(many=True))
        order = await case.create("PolyOrder", name="Order", amount=7)
        contact = await case.create("PolyContact", name="Contact", amount=40)
        item = await case.create(
            "PolyItem", name="Item", amount=3, link=[typed(order), typed(contact)]
        )
        reader = await harness.container.get(RecordReader)
        assert item.values["orderCount"] == 1
        assert item.values["orderAmount"] == ORDER_AMOUNT
        assert item.values["orderName"] == ("Order",)
        assert (await reader.get("PolyOrder", order.id)).values[
            "total"
        ] == INITIAL_AMOUNT
        assert (await reader.get("PolyContact", contact.id)).values[
            "total"
        ] == INITIAL_AMOUNT

        other = await case.create("PolyOrder", name="Other", amount=10)
        await case.update(item, link={"add": [typed(other)], "remove": [typed(order)]})
        current = await reader.get("PolyItem", item.id)
        assert current.values["orderCount"] == 1
        assert current.values["orderAmount"] == UPDATED_ORDER_AMOUNT
        assert current.values["copiedName"] == ("Other",)
        assert (await reader.get("PolyOrder", order.id)).values["count"] == 0
        await case.update(item, amount=9)
        assert (await reader.get("PolyOrder", other.id)).values[
            "total"
        ] == UPDATED_AMOUNT
        assert (await reader.get("PolyContact", contact.id)).values[
            "total"
        ] == UPDATED_AMOUNT
        await case.update(contact, services=[])
        assert (await reader.get("PolyItem", item.id)).values["orderCount"] == 1
        assert (await reader.get("PolyContact", contact.id)).values["count"] == 0

    run_identity_scenario(scenario, timeout=90)
