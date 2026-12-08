"""Both clients publish the same order, catalogue and payment allocation metadata."""

import json
from pathlib import Path
from typing import Literal, cast

type OrderTotalVariant = Literal["items", "payments"]


def order_payment_documents(variant: OrderTotalVariant) -> list[dict[str, object]]:
    path = Path(__file__).parents[2] / "client/tests/fixtures/order-payments.json"
    documents: list[dict[str, object]] = json.loads(path.read_text(encoding="utf-8"))
    if variant == "payments":
        entities = {entity["key"]: entity for entity in documents}
        order = cast("dict[str, object]", entities["Order"]["fields"])
        lines = cast("dict[str, object]", entities["ServiceItem"]["fields"])
        order["paidAmount"] = {
            "type": "rollup",
            "config": {
                "calculation": {
                    "path": "payments.amount",
                    "aggregate": "sum",
                    "filter": [{"field": "status", "op": "eq", "value": "completed"}],
                }
            },
        }
        order["dueAmount"] = lines["dueAmount"]
    return documents
