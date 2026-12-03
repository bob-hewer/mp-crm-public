"""Contact projection does not turn arbitrary bad data into a valid calculation."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import cast
from uuid import uuid4

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.engine import CalculationEngine
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.models import RecordResult
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import MemorySource, relation_documents


@pytest.mark.parametrize(
    ("kind", "invalid"), [("email", "bad email"), ("phone", "bad")]
)
def test_unproven_contact_lookup_output_remains_strict(kind: str, invalid: str) -> None:
    documents = relation_documents()
    fields = cast("dict[str, object]", documents[0]["fields"])
    fields["value"] = {"type": kind}
    outputs = cast("dict[str, object]", documents[1]["fields"])
    outputs["contactValue"] = {
        "type": "lookup",
        "config": {"calculation": {"path": "project.value"}},
    }
    catalogue = CalculationCatalogue([parse_definition(item) for item in documents])
    project, item = (
        RecordReference("CalcProject", uuid4()),
        RecordReference("CalcItem", uuid4()),
    )
    now = datetime.now(UTC)
    source = MemorySource(
        {
            project: RecordResult(
                "CalcProject",
                project.record_id,
                1,
                now,
                now,
                None,
                {"name": "Corrupt", "value": invalid},
            ),
            item: RecordResult(
                "CalcItem", item.record_id, 1, now, now, None, {"name": "Item"}
            ),
        },
        {(item, "project"): (project,)},
    )

    async def scenario() -> None:
        with pytest.raises(ValueValidationError):
            await CalculationEngine(catalogue, source).value(item, "contactValue")

    asyncio.run(scenario())
