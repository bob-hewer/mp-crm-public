"""Audit metadata, public envelopes and snapshot consumers share field semantics."""

import asyncio
import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import cast
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.api.auth_schemas import RecordResponse
from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.interpreter import Budget
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission
from mp_crm.core.execution.changes import ChangeBuffer
from mp_crm.core.execution.context import ensure_context
from mp_crm.core.integrations.event_projection import IntegrationEventProjection
from mp_crm.core.integrations.models import WebhookJob
from mp_crm.core.workflows.event_settings import EventSettings
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.calculations.invalidation import affected_outputs, invalidated_records
from mp_crm.orm.calculations.materializer import MaterializationPlan, materialize
from mp_crm.orm.collaboration.capture import capture_feed
from mp_crm.presentation.layouts import parse_layout, project_layout
from mp_crm.records.codec import encode
from mp_crm.records.condition_inputs import record_candidate
from mp_crm.records.definitions import parse_definition
from mp_crm.records.field_catalogue import envelope_field_sources
from mp_crm.records.filter_matcher import ConditionContext
from mp_crm.records.models import RecordResult
from mp_crm.records.reader import RecordReader
from mp_crm.records.storage import record_table
from mp_crm.relations.models import RecordReference
from tests.test_audit_field_capabilities import source
from tests.test_calculation_invalidation import AncestorSource
from tests.test_calculations_metadata import MemorySource, relation_documents
from tests.workspace_access_support import crm_policy


def record() -> RecordResult:
    stamp = datetime(2026, 11, 28, tzinfo=UTC)
    return RecordResult(
        "AuditExample",
        uuid4(),
        1,
        stamp,
        stamp,
        None,
        {"name": "Visible"},
        created_by=uuid4(),
        updated_by=uuid4(),
    )


@pytest.mark.parametrize("key", ["createdAt", "updatedAt", "createdBy", "updatedBy"])
def test_public_api_omits_denied_audit_fields_and_retains_nullable_author(
    key: str,
) -> None:
    definition = parse_definition(source())
    decision = RecordDecision(
        definition,
        crm_policy(
            1,
            (
                Permission(definition.key, "read", "all"),
                Permission(definition.key, "read", "denied", key),
            ),
        ),
    )
    row = decision.public_record(replace(record(), created_by=None))
    serialized = RecordResponse.from_record(row).model_dump(by_alias=True)
    assert key not in serialized
    if key != "createdBy":
        assert serialized["createdBy"] is None


@pytest.mark.parametrize("denied", ["createdAt", "updatedAt", "createdBy", "updatedBy"])
def test_webhook_audit_changes_follow_current_field_permissions(denied: str) -> None:
    definition = parse_definition(source())
    decision = RecordDecision(
        definition,
        crm_policy(
            1,
            (
                Permission(definition.key, "read", "all"),
                Permission(definition.key, "read", "denied", denied),
            ),
        ),
    )
    authorization = AsyncMock(spec=RecordAuthorization)
    authorization.resolve.return_value = decision
    reader = AsyncMock(spec=RecordReader)
    reader.count.return_value = 1
    fields = ["createdAt", "createdBy", "name", "unknown", "updatedAt", "updatedBy"]
    job = WebhookJob(
        subscriptionId=uuid4(),
        event={
            "type": "record.update",
            "objectKey": definition.key,
            "recordId": str(uuid4()),
            "changedFields": fields,
        },
    )
    with ensure_context():
        event = asyncio.run(
            IntegrationEventProjection(authorization, reader).project(uuid4(), job)
        )
    assert event["changedFields"] == [
        key for key in fields if key not in {denied, "unknown"}
    ]


def test_opted_in_audit_changes_enter_feed_and_workflow_snapshots() -> None:
    raw = source() | {"feedEnabled": True}
    fields = cast("dict[str, object]", raw["fields"])
    fields.update(
        {
            key: {**value, "showInFeed": key in {"updatedAt", "updatedBy"}}
            for key, value in envelope_field_sources().items()
        }
    )
    definition = parse_definition(raw)
    before = record()
    after = replace(
        before,
        version=2,
        updated_at=before.updated_at + timedelta(days=1),
        updated_by=uuid4(),
    )
    buffer = ChangeBuffer()
    with ensure_context():
        buffer.record(definition.id, before, after)
    (change,) = buffer.entries()
    details = cast("dict[str, object]", json.loads(change.details_json))
    assert details["changedFields"] == ["updatedAt", "updatedBy"]
    executor = MagicMock(spec=AsyncSession)
    executor.scalar = AsyncMock(return_value=True)
    executor.execute = AsyncMock()
    with patch(
        "mp_crm.orm.collaboration.capture.Registry.all",
        new=AsyncMock(return_value=[definition]),
    ):
        asyncio.run(capture_feed(executor, (change,)))
    statement = executor.execute.call_args.args[0]
    changes = cast("dict[str, object]", statement.compile().params["changes"])
    assert set(changes) == {"updatedAt", "updatedBy"}
    author = cast("dict[str, object]", changes["updatedBy"])
    assert author["fieldType"] == "relation"
    assert author["after"] == {"objectKey": "User", "id": str(after.updated_by)}
    settings = EventSettings.model_validate(
        {
            "fields": ["updatedAt"],
            "filters": [
                {
                    "field": "updatedAt",
                    "op": "gt",
                    "value": before.updated_at.isoformat(),
                },
                {
                    "field": "updatedBy",
                    "op": "eq",
                    "value": {"$context": "current_user"},
                },
            ],
        }
    )
    assert settings.matches(
        details, definition, ConditionContext(actor_id=after.updated_by)
    )
    assert not settings.matches(
        details, definition, ConditionContext(actor_id=before.updated_by)
    )


@pytest.mark.parametrize(
    ("kind", "key"), [("kanban", "createdAt"), ("mobile_detail", "$createdAt")]
)
def test_saved_canonical_and_legacy_audit_layouts_respect_field_permissions(
    kind: str, key: str
) -> None:
    definition = parse_definition(source())
    layout = parse_layout(
        {
            "formatVersion": 3,
            "entity": definition.key,
            "kind": kind,
            "fields": ["name", key],
        },
        definition,
    )
    decision = RecordDecision(
        definition,
        crm_policy(
            1,
            (
                Permission(definition.key, "read", "all"),
                Permission(definition.key, "read", "denied", "createdAt"),
            ),
        ),
    )
    assert project_layout(layout, decision)["fields"] == ["name"]


def test_condition_candidate_contains_trusted_audit_values() -> None:
    current = record()
    values = record_candidate(parse_definition(source()), current, {"name": "Draft"})
    assert values["name"] == "Draft"
    assert values["createdAt"] == encode(current.created_at)
    assert values["createdBy"] == str(current.created_by)


def test_materialized_changes_invalidate_updated_at_dependents() -> None:
    raw = source()
    cast("dict[str, object]", raw["fields"]).update(
        {
            "number": {"type": "integer"},
            "double": {
                "type": "integer",
                "formula": {"enabled": True, "expression": "number * 2"},
            },
            "stamp": {
                "type": "datetime",
                "formula": {"enabled": True, "expression": "updatedAt"},
            },
        }
    )
    catalogue = CalculationCatalogue([parse_definition(raw)])
    reference = RecordReference("AuditExample", uuid4())
    changed = {reference: frozenset({"number"})}
    assert affected_outputs(catalogue, frozenset({reference}), changed) == {
        ("AuditExample", "double"),
        ("AuditExample", "stamp"),
    }
    affected = asyncio.run(
        invalidated_records(
            AncestorSource(),
            catalogue,
            frozenset({reference}),
            Budget(),
            changed_fields=changed,
        )
    )
    assert affected == {reference: frozenset({"double", "stamp"})}


def test_materialization_uses_one_timestamp_for_own_formula_and_related_rollup() -> (
    None
):
    documents = relation_documents()
    project_fields = cast("dict[str, object]", documents[0]["fields"])
    documents[0]["fields"] = {key: project_fields[key] for key in ("name", "items")} | {
        "latest": {
            "type": "rollup",
            "config": {"calculation": {"path": "items.updatedAt", "aggregate": "max"}},
        },
    }
    item_fields = cast("dict[str, object]", documents[1]["fields"])
    documents[1]["fields"] = {key: item_fields[key] for key in ("name", "project")} | {
        "number": {"type": "integer"},
        "double": {
            "type": "integer",
            "formula": {"enabled": True, "expression": "number * 2"},
        },
        "stamp": {
            "type": "datetime",
            "formula": {"enabled": True, "expression": "updatedAt"},
        },
    }
    catalogue = CalculationCatalogue([parse_definition(raw) for raw in documents])
    project = RecordReference("CalcProject", uuid4())
    child = RecordReference("CalcItem", uuid4())
    earlier = datetime(2026, 1, 1, tzinfo=UTC)
    data = MemorySource(
        {
            project: RecordResult(
                project.object_key,
                project.record_id,
                1,
                earlier,
                earlier,
                None,
                {"name": "Parent", "latest": earlier},
            ),
            child: RecordResult(
                child.object_key,
                child.record_id,
                1,
                earlier,
                earlier,
                None,
                {"name": "Child", "number": 2, "double": 2, "stamp": earlier},
            ),
        },
        {(project, "items"): (child,)},
    )
    repository = MagicMock(spec=CalculationDataSource)
    repository.records_by_reference = AsyncMock(side_effect=data.records_by_reference)
    repository.record = AsyncMock(side_effect=data.record)
    repository.related = AsyncMock(side_effect=data.related)
    repository.related_many = AsyncMock(side_effect=data.related_many)
    repository.table = AsyncMock(side_effect=record_table)
    repository.executor = MagicMock(execute=AsyncMock())
    plan = MaterializationPlan(references=frozenset({project, child}))

    async def scenario() -> None:
        with patch("mp_crm.orm.calculations.materializer.record_change") as captured:
            await materialize(repository, catalogue, plan)
            written = {
                call.args[3].object_key: call.args[3]
                for call in captured.call_args_list
            }
            assert set(written) == {"CalcItem", "CalcProject"}
            stamp = written["CalcItem"].updated_at
            assert stamp > earlier
            assert written["CalcItem"].values["stamp"] == stamp
            assert written["CalcProject"].values["latest"] == stamp
            for row in written.values():
                data.records[RecordReference(row.object_key, row.id)] = row
            captured.reset_mock()
            await materialize(repository, catalogue, plan)
            captured.assert_not_called()

    asyncio.run(scenario())
