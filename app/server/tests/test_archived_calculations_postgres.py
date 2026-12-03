"""Archive/rebuild/read use the same active calculation catalogue."""

from __future__ import annotations

from decimal import Decimal
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.models import Permission
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_metadata import scalar_document
from tests.test_calculations_postgres import apply_test_definitions

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ACTIVE_VALUE = 7
REBUILT_VALUE = 8


@pytest.mark.parametrize("storage", ["stored", "virtual"])
def test_archive_computed_field_keeps_active_read_preview_and_rebuild(
    storage: str,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        document = scalar_document({"enabled": True, "expression": "quantity * price"})
        fields = cast("dict[str, object]", document["fields"])
        total = cast("dict[str, object]", fields["total"])
        if storage == "virtual":
            total["storage"] = storage
        fields["active"] = {
            "type": "integer",
            "storage": "virtual",
            "formula": {"enabled": True, "expression": "quantity + 1"},
        }
        await apply_test_definitions(harness, [document])
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 6, "price": "2"}
        )
        assert row.values["total"] == Decimal(12)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            stale = await registry.get(connection, "CalcScalar")
        total["archived"] = True
        # Real publication invokes rebuild with the archived field still defined.
        await apply_test_definitions(harness, [document])
        current = await reader.get("CalcScalar", row.id)
        assert "total" not in current.values
        assert current.values["active"] == ACTIVE_VALUE
        runtime = await harness.container.get(ICalculationRuntime)
        uow = await harness.container.get(IUnitOfWork)

        async def preview() -> None:
            result = await runtime.preview(current, ())
            assert result.values == {"active": 7}
            with pytest.raises(CalculationError, match="current applied definition"):
                await runtime.read((current,), raw_definition=stale)

        await uow.execute(preview, read=True)
        await permission_rules(
            harness,
            case,
            Permission("CalcScalar", "read", "all"),
            Permission("CalcScalar", "read", "denied", "quantity"),
        )
        await assign_test_role(harness, case)
        response = await client.get(
            f"/api/records/CalcScalar/{row.id}", headers=case.member_headers
        )
        assert response.status_code == HTTPStatus.OK, response.text
        values = response.json()["values"]
        assert "total" not in values
        assert "quantity" not in values
        assert values["active"] == ACTIVE_VALUE
        # A later active formula change rebuilds without dispatching the archive.
        active = cast("dict[str, object]", fields["active"])
        active["formula"] = {"enabled": True, "expression": "quantity + 2"}
        await apply_test_definitions(harness, [document])
        assert (await reader.get("CalcScalar", row.id)).values[
            "active"
        ] == REBUILT_VALUE
        total["archived"] = False
        await apply_test_definitions(harness, [document])
        assert (await reader.get("CalcScalar", row.id)).values["total"] == Decimal(12)

    run_http_scenario(scenario)
