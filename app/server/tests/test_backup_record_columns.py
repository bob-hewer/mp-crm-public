"""Record-row shape diagnostics use the physical schema and archive identity."""

import asyncio
from unittest.mock import create_autospec
from uuid import uuid4

import pytest

from mp_crm.core.configuration.backup_plan import RestorePlan
from mp_crm.orm.configuration.backup_records import (
    BackupRecordStore,
    Row,
    record_tables,
    validate_record_selection,
)
from mp_crm.records.definitions import parse_definition


@pytest.mark.parametrize("accepted_schema", [False, True])
def test_record_preview_reports_exact_source_columns(*, accepted_schema: bool) -> None:
    def schema(persistence: str, column: str) -> dict[str, object]:
        return {
            "formatVersion": 2,
            "key": "Contact",
            "persistence": persistence,
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                column: {"type": "short_text"},
            },
        }

    current = record_tables((parse_definition(schema("system", "localField")),))
    proposed = record_tables((parse_definition(schema("physical", "archiveField")),))
    identity, source = str(uuid4()), str(uuid4())
    row: Row = {
        "identity": {"id": identity},
        "values": {
            "record_id": identity,
            "name": None,
            "unrecognized": "private value",
        },
        "relations": {},
    }
    plan = RestorePlan(
        {}, archive_ids={identity: source}, records={"Contact": {identity: row}}
    )
    store = create_autospec(BackupRecordStore, instance=True)
    store.existing_record_objects.return_value = {}
    asyncio.run(
        validate_record_selection(
            store,
            plan,
            proposed,
            current,
            {"entity:Contact": b"{}"} if accepted_schema else {},
        )
    )
    expected = {
        ("missingRecordColumn", "archiveField" if accepted_schema else "localField"),
        ("unknownRecordColumn", "unrecognized"),
    }
    # Ordinary physical records can store NULL in a product-required field.
    # This fixture's system-record storage enforces NOT NULL on the same field.
    if not accepted_schema:
        expected.add(("nullRecordColumn", "name"))
    assert {(issue["reason"], issue["field"]) for issue in plan.issues} == expected
    for issue in plan.issues:
        assert issue["identity"] == source
        assert issue["section"] == "records:Contact"
        assert issue["schemaSource"] == (
            "archive" if accepted_schema else "destination"
        )
        assert "private value" not in issue.values()
