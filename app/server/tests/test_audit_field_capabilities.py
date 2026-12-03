"""Audit values share readable capabilities without becoming ordinary write columns."""

from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import UTC, datetime
from typing import cast
from uuid import uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import dialect

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.engine import CalculationEngine
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.models import Permission
from mp_crm.core.configuration.administration import prepare_candidate_bundle
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.workflows.definition import Node
from mp_crm.core.workflows.value_validation import ValueType, compatible, node_outputs
from mp_crm.orm.record_filter_compiler import compile_record_filters
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.serialization import record_payload
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.records.write_access import RecordWriteAccess
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import MemorySource, relation_documents
from tests.test_configuration_pipelines import portable_bundle
from tests.workspace_access_support import crm_policy


def source() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "AuditExample",
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": True}},
    }


def decision(definition: ObjectDefinition) -> RecordDecision:
    return RecordDecision(
        definition,
        crm_policy(1, (Permission(definition.key, "*", "all"),)),
        actor_id=uuid4(),
    )


def descriptors(current: RecordDecision) -> dict[str, dict[str, object]]:
    fields = cast(
        "list[dict[str, object]]", AuthorizedMetadata.project(current)["fields"]
    )
    return {str(field["key"]): field for field in fields}


def test_legacy_sources_publish_queryable_read_only_audit_fields() -> None:
    definition = parse_definition(source())
    fields = descriptors(decision(definition))
    assert {"createdAt", "updatedAt", "createdBy", "updatedBy"} <= fields.keys()
    for key in ("createdAt", "updatedAt", "createdBy", "updatedBy"):
        assert fields[key]["storage"] == "envelope"
        assert fields[key]["writable"] is False
        assert fields[key]["uiEditable"] is False
        assert fields[key]["api"] == {"read": True, "write": False}
        assert fields[key]["query"] == {"filter": True, "sort": True, "search": False}
        assert "eq" in cast("list[str]", fields[key]["filterOperators"])
    assert fields["createdBy"]["config"] == {"referenceTarget": "User"}
    assert "createdAt" not in record_table(definition).c
    assert [field.key for field in definition.fields] == ["name"]


def test_audit_settings_use_existing_source_fields_without_storage_additions() -> None:
    original = source()
    fields = cast("dict[str, object]", original["fields"])
    fields["createdAt"] = {
        "type": "datetime",
        "storage": "envelope",
        "editability": "read_only",
        "api": {"read": True, "write": False},
        "showInFeed": True,
        "presentation": {"list": False},
    }
    definition = parse_definition(original)
    field = descriptors(decision(definition))["createdAt"]
    assert field["showInFeed"] is True
    assert cast("dict[str, object]", field["presentation"])["list"] is False
    assert [value.key for value in definition.fields] == ["name"]
    with pytest.raises(ValueValidationError):
        RecordWriteAccess().check(definition, "update", {"createdAt": "2026-11-28"})


@pytest.mark.parametrize("flag", ["required", "archived", "hidden", "showInFeed"])
def test_envelope_boolean_settings_reject_numeric_values(flag: str) -> None:
    raw = source()
    cast("dict[str, object]", raw["fields"])["createdAt"] = {
        "storage": "envelope",
        flag: 0,
    }
    with pytest.raises(DefinitionError, match=flag):
        parse_definition(raw)


@pytest.mark.parametrize("key", ["createdAt", "updatedAt", "createdBy", "updatedBy"])
def test_audit_queries_obey_explicit_field_denials(key: str) -> None:
    definition = parse_definition(source())
    current = RecordDecision(
        definition,
        crm_policy(
            1,
            (
                Permission(definition.key, "read", "all"),
                Permission(definition.key, "read", "denied", key),
            ),
        ),
    )
    assert key not in descriptors(current)
    with pytest.raises(AccessDeniedError):
        current.parse_query([{"field": key, "op": "is_not_null"}])
    stamp = datetime(2026, 11, 28, tzinfo=UTC)
    record = RecordResult(
        definition.key,
        uuid4(),
        1,
        stamp,
        stamp,
        None,
        {"name": "Visible"},
        created_by=uuid4(),
        updated_by=uuid4(),
    )
    assert key not in record_payload(current.public_record(record))
    assert current.read_projection().stored_keys(definition) == ("name",)


@pytest.mark.parametrize(
    ("key", "value", "column"),
    [
        ("createdAt", "2026-11-28T00:00:00Z", "created_at"),
        ("updatedAt", "2026-11-28T00:00:00Z", "updated_at"),
        ("createdBy", "11111111-1111-4111-8111-111111111111", "created_by_user_id"),
        ("updatedBy", "11111111-1111-4111-8111-111111111111", "updated_by_user_id"),
    ],
)
def test_audit_filter_and_sort_use_identity_columns(
    key: str, value: str, column: str
) -> None:
    current = decision(parse_definition(source()))
    query = current.query_plan(
        [{"field": key, "op": "eq", "value": value}], sort_field=key
    )
    table = record_table(current.definition)
    statement = select(identity_table.c.id).where(
        *compile_record_filters(
            table=table, filters=query.filters, selection=query.selection
        )
    )
    sql = str(statement.compile(dialect=dialect()))
    assert column in sql
    assert query.sort_field == key


def test_current_user_can_filter_audit_authors() -> None:
    current = decision(parse_definition(source()))
    query = current.query_plan(
        [{"field": "createdBy", "op": "eq", "value": {"$context": "current_user"}}]
    )
    table = record_table(current.definition)
    sql = str(
        select(identity_table.c.id)
        .where(
            *compile_record_filters(
                table=table, filters=query.filters, selection=query.selection
            )
        )
        .compile(dialect=dialect())
    )
    assert "created_by_user_id" in sql


def test_schedule_membership_preserves_individual_capabilities() -> None:
    raw = source()
    cast("dict[str, object]", raw["fields"]).update(
        starts={"type": "datetime"}, ends={"type": "datetime"}
    )
    raw["ui"] = {
        "recordViews": {
            "calendar": {"enabled": True, "startField": "starts", "endField": "ends"}
        }
    }
    fields = descriptors(decision(parse_definition(raw)))
    assert fields["starts"]["schedulePart"] is True
    assert fields["starts"]["query"] == {"filter": True, "sort": True, "search": False}
    assert cast("dict[str, object]", fields["starts"]["presentation"])["detail"] is True


def test_workflow_record_outputs_publish_typed_audit_envelope_paths() -> None:
    current = decision(parse_definition(source()))
    node = Node(
        id="previous",
        label="Previous record",
        kind="read",
        config={"objectKey": current.definition.key, "recordId": str(uuid4())},
    )
    outputs = node_outputs(node, {current.definition.key: current})
    assert outputs["steps.previous.createdAt"] == ValueType("datetime")
    assert outputs["steps.previous.updatedAt"] == ValueType("datetime")
    assert compatible(
        outputs["steps.previous.createdBy"], ValueType("relation", ("User",))
    )
    assert compatible(
        outputs["steps.previous.updatedBy"], ValueType("relation", ("User",))
    )
    assert "steps.previous.values.createdAt" not in outputs


def test_formulas_lookups_and_rollups_read_envelope_values() -> None:
    documents = relation_documents()
    project_fields = cast("dict[str, object]", documents[0]["fields"])
    project_fields.update(
        latest={
            "type": "rollup",
            "config": {"calculation": {"path": "items.updatedAt", "aggregate": "max"}},
        },
        authors={
            "type": "lookup",
            "config": {"calculation": {"path": "items.createdBy"}},
        },
        createdCopy={
            "type": "datetime",
            "formula": {"enabled": True, "expression": "createdAt"},
        },
    )
    catalogue = CalculationCatalogue([parse_definition(raw) for raw in documents])
    project = RecordReference("CalcProject", uuid4())
    child = RecordReference("CalcItem", uuid4())
    earlier = datetime(2026, 11, 27, tzinfo=UTC)
    later = datetime(2026, 11, 28, tzinfo=UTC)
    author = uuid4()
    data = MemorySource(
        {
            project: RecordResult(
                "CalcProject",
                project.record_id,
                1,
                earlier,
                earlier,
                None,
                {"name": "P"},
            ),
            child: RecordResult(
                "CalcItem",
                child.record_id,
                1,
                earlier,
                later,
                None,
                {"name": "C"},
                created_by=author,
            ),
        },
        {(project, "items"): (child,)},
    )

    async def scenario() -> None:
        engine = CalculationEngine(catalogue, data)
        assert await engine.value(project, "createdCopy") == earlier
        assert await engine.value(project, "latest") == later
        assert await engine.value(project, "authors") == (str(author),)

    asyncio.run(scenario())


def test_factory_allows_feed_and_reports_protected_property() -> None:
    raw = source()
    original = parse_definition(raw)
    catalogue = SystemCatalogue((original,))
    proposed = deepcopy(raw)
    cast("dict[str, dict[str, object]]", proposed["fields"])["name"].update(
        showInFeed=True, presentation={"list": False}, query={"sort": False}
    )
    candidate = parse_definition(proposed)
    catalogue.validate(candidate, current=original)
    cast("dict[str, dict[str, object]]", proposed["fields"])["name"]["required"] = False
    with pytest.raises(DefinitionError, match=r"name.*required"):
        catalogue.validate(parse_definition(proposed), current=original)


def test_factory_accepts_explicit_unchanged_protected_defaults() -> None:
    raw = source()
    original = parse_definition(raw)
    proposed = deepcopy(raw)
    cast("dict[str, dict[str, object]]", proposed["fields"])["name"].update(
        api={"read": True, "write": True},
        config={},
        rules={},
        storage="column",
        editability="editable",
        archived=False,
        hidden=False,
        showInFeed=True,
    )
    SystemCatalogue((original,)).validate(parse_definition(proposed), current=original)


def test_service_bundle_accepts_unchanged_protected_properties_with_feed_change() -> (
    None
):
    raw = source() | {"serviceManaged": True}
    payload: dict[str, object] = {
        "formatVersion": 1,
        "entities": [raw],
        "layouts": [],
        "navigation": None,
        "translations": {},
    }
    current = ConfigurationBundle.parse(payload)
    changed = deepcopy(payload)
    entity = cast("list[dict[str, object]]", changed["entities"])[0]
    entity["feedEnabled"] = True
    cast("dict[str, dict[str, object]]", entity["fields"])["name"]["showInFeed"] = True
    candidate, edits = prepare_candidate_bundle(
        changed, current, catalogue=SystemCatalogue(current.definitions)
    )
    assert not edits
    assert candidate.definitions[0].field("name").show_in_feed is True
    assert candidate.definitions[0].feed_enabled is True


def test_pipeline_feed_settings_survive_projection_and_protected_changes_fail() -> None:
    payload = portable_bundle()
    current = ConfigurationBundle.parse(payload)
    entity = cast("list[dict[str, object]]", payload["entities"])[0]
    fields = cast("dict[str, dict[str, object]]", entity["fields"])
    key = next(
        key
        for key, field in fields.items()
        if cast("dict[str, object]", field.get("config", {})).get("pipelineRole")
        == "enteredAt"
    )
    fields[key]["showInFeed"] = True
    candidate, _ = prepare_candidate_bundle(payload, current)
    assert candidate.definitions[0].field(key).show_in_feed is True
    fields[key]["api"] = {"read": False}
    with pytest.raises(DefinitionError, match=rf"{key}.*api"):
        prepare_candidate_bundle(payload, current)


def test_group_can_author_envelope_feed_settings() -> None:
    raw = source() | {"key": "Group", "persistence": "system"}
    original = parse_definition(raw)
    proposed = deepcopy(raw)
    cast("dict[str, object]", proposed["fields"])["createdAt"] = {
        "storage": "envelope",
        "showInFeed": True,
    }
    SystemCatalogue((original,)).validate(parse_definition(proposed), current=original)
