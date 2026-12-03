"""Installed ordinary author-named fields remain distinct from audit envelopes."""

from __future__ import annotations

import json
from dataclasses import replace
from datetime import UTC, datetime
from typing import cast
from uuid import UUID

import pytest
from sqlalchemy import Column, Integer, MetaData, Table, select
from sqlalchemy.dialects.postgresql import dialect

from mp_crm.api.openapi_projection import build_openapi
from mp_crm.bootstrap.system_resources import system_catalogue
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.models import Permission
from mp_crm.orm.record_fields import record_field_column
from mp_crm.orm.record_filter_compiler import compile_record_filters
from mp_crm.presentation.calendar_values import event_payload
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.records.condition_inputs import record_candidate
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.field_catalogue import (
    payload_field_values,
    readable_fields,
    record_field_value,
    record_field_values,
)
from mp_crm.records.filters import parse_filters
from mp_crm.records.models import ObjectDefinition, RecordResult, ScalarValue
from mp_crm.records.registry import Registry
from mp_crm.records.serialization import record_payload
from mp_crm.records.storage import record_table
from mp_crm.records.system_catalogue import omit_editable_field_settings
from mp_crm.records.write_access import RecordWriteAccess
from mp_crm.relations.graph import RelationGraph
from tests.workspace_access_support import crm_policy

STAMP = datetime(2026, 11, 27, 12, tzinfo=UTC)
ACTOR = UUID("11111111-1111-4111-8111-111111111111")
OBJECT = UUID("22222222-2222-4222-8222-222222222222")
AUTHOR_FIELD = UUID("33333333-3333-4333-8333-333333333333")


def legacy_source(key: str, kind: str = "short_text") -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "LegacyAuthors",
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}, key: {"type": kind}},
    }


def legacy_record(key: str, value: ScalarValue) -> RecordResult:
    return RecordResult(
        "LegacyAuthors",
        UUID("44444444-4444-4444-8444-444444444444"),
        1,
        STAMP,
        STAMP,
        None,
        {"name": "Imported", key: value},
        created_by=ACTOR,
        updated_by=ACTOR,
    )


def authorized(definition: ObjectDefinition) -> RecordDecision:
    return RecordDecision(
        definition,
        crm_policy(1, (Permission(definition.key, "*", "all"),)),
        actor_id=ACTOR,
    )


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
@pytest.mark.parametrize("kind", ["short_text", "integer", "date"])
def test_installed_author_named_field_keeps_its_storage_and_identity(
    key: str, kind: str
) -> None:
    source = legacy_source(key, kind)
    restored = Registry.definition_from_snapshot(
        OBJECT,
        json.dumps(source),
        [
            {
                "id": UUID("55555555-5555-4555-8555-555555555555"),
                "key": "name",
                "type": "short_text",
                "required": False,
                "has_default": False,
                "default_value": None,
            },
            {
                "id": AUTHOR_FIELD,
                "key": key,
                "type": kind,
                "required": False,
                "has_default": False,
                "default_value": None,
            },
        ],
    )
    assert restored.id == OBJECT
    field = restored.field(key)
    assert field.id == AUTHOR_FIELD
    assert field.storage == "column"
    assert field.type == kind
    assert field.potentially_editable
    assert json.loads(restored.snapshot)["fields"][key] == {"type": kind}
    assert [value for value in readable_fields(restored) if value.key == key] == [field]


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
@pytest.mark.parametrize("value", ["Imported author", 42, None])
def test_ordinary_values_take_precedence_in_calculations_and_event_inputs(
    key: str, value: ScalarValue
) -> None:
    record = legacy_record(key, value)
    definition = parse_definition(
        legacy_source(key, "integer" if isinstance(value, int) else "short_text")
    )
    assert record_field_value(record, key) == value
    assert record_field_values(record, definition)[key] == value
    assert payload_field_values(record_payload(record))[key] == value


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_record_payload_keeps_audit_author_separate_from_ordinary_value(
    key: str,
) -> None:
    payload = record_payload(legacy_record(key, "Imported author"))
    assert payload[key] == str(ACTOR)
    assert cast("dict[str, object]", payload["values"])[key] == "Imported author"


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_openapi_describes_audit_author_alongside_ordinary_read_and_write_value(
    key: str,
) -> None:
    current = authorized(parse_definition(legacy_source(key, "integer")))
    document = build_openapi(
        {"paths": {}},
        {
            "objects": [AuthorizedMetadata.project(current)],
            "administrator": True,
            "policyRevision": 1,
        },
        "session",
    )
    components = cast("dict[str, object]", document["components"])
    schemas = cast("dict[str, dict[str, object]]", components["schemas"])
    record = schemas["MpEntity_LegacyAuthors_Record"]
    properties = cast("dict[str, dict[str, object]]", record["properties"])
    assert key in properties
    assert {"type": "string"} in cast("list[object]", properties[key]["anyOf"])
    assert key in cast("list[str]", record["required"])
    for name in ("Record", "Create", "Patch"):
        schema = schemas["MpEntity_LegacyAuthors_" + name]
        properties = cast("dict[str, dict[str, object]]", schema["properties"])
        fields = cast(
            "dict[str, dict[str, object]]", properties["values"]["properties"]
        )
        alternatives = cast("list[dict[str, object]]", fields[key]["anyOf"])
        assert any(value.get("type") == "integer" for value in alternatives)
        assert {"type": "null"} in alternatives


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_hidden_audit_envelope_does_not_hide_a_present_ordinary_value(key: str) -> None:
    record = replace(
        legacy_record(key, "Imported author"), hidden_envelope_fields=(key,)
    )
    assert record_field_value(record, key) == "Imported author"
    definition = parse_definition(legacy_source(key))
    assert record_field_values(record, definition)[key] == "Imported author"
    payload = record_payload(record)
    assert key not in payload
    assert cast("dict[str, object]", payload["values"])[key] == "Imported author"


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_partial_calendar_projection_does_not_fabricate_an_ordinary_author_value(
    key: str,
) -> None:
    source = legacy_source(key, "integer")
    cast("dict[str, object]", source["fields"])["starts"] = {"type": "datetime"}
    source["ui"] = {
        "recordViews": {
            "calendar": {"enabled": True, "startField": "starts", "point": True}
        }
    }
    definition = parse_definition(source)
    spec = entity_ui(definition).calendar
    assert spec is not None
    record = replace(
        legacy_record(key, None), values={"name": "Imported", "starts": STAMP}
    )
    payload = event_payload(record, spec, definition)
    assert payload is not None
    assert key not in cast("dict[str, object]", payload["values"])
    assert record_payload(record)[key] == str(ACTOR)


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_partial_condition_input_does_not_fabricate_an_ordinary_author_value(
    key: str,
) -> None:
    definition = parse_definition(legacy_source(key))
    record = replace(legacy_record(key, None), values={"name": "Imported"})
    assert key not in record_candidate(definition, record, {})


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_ordinary_author_named_fields_remain_editable_and_obey_acl(key: str) -> None:
    definition = parse_definition(legacy_source(key))
    current = authorized(definition)
    fields = cast(
        "list[dict[str, object]]", AuthorizedMetadata.project(current)["fields"]
    )
    descriptor = next(field for field in fields if field["key"] == key)
    assert descriptor["storage"] == "column"
    assert descriptor["uiEditable"] is True
    assert descriptor["api"] == {"read": True, "write": True}
    RecordWriteAccess().check(definition, "update", {key: "Edited"})
    current.validate_values({key: "Edited"}, "update")
    assert (
        record_candidate(definition, legacy_record(key, "Imported"), {key: "Edited"})[
            key
        ]
        == "Edited"
    )

    denied = RecordDecision(
        definition,
        crm_policy(
            1,
            (
                Permission(definition.key, "read", "all"),
                Permission(definition.key, "read", "denied", key),
            ),
        ),
    )
    visible = record_payload(denied.public_record(legacy_record(key, "Imported")))
    assert key not in cast("dict[str, object]", visible["values"])
    with pytest.raises(AccessDeniedError):
        denied.parse_query([{"field": key, "op": "eq", "value": "Imported"}])


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_sql_field_resolution_prefers_an_existing_ordinary_column(key: str) -> None:
    table = Table("legacy_authors", MetaData(), Column(key, Integer))
    column = record_field_column(table, key)
    assert column.compare(table.c[key])
    assert column.type.python_type is int


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_ordinary_author_named_queries_use_the_field_type_and_column(key: str) -> None:
    definition = parse_definition(legacy_source(key, "integer"))
    query = authorized(definition).query_plan([{"field": key, "op": "eq", "value": 42}])
    table = record_table(definition)
    sql = str(
        select(table.c[key])
        .where(
            *compile_record_filters(
                table=table, filters=query.filters, selection=query.selection
            )
        )
        .compile(dialect=dialect(), compile_kwargs={"literal_binds": True})
    )
    assert f'."{key}" = 42' in sql
    assert "created_by_user_id" not in sql
    assert "updated_by_user_id" not in sql


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_ordinary_text_author_field_does_not_gain_audit_current_user_operand(
    key: str,
) -> None:
    definition = parse_definition(legacy_source(key))
    with pytest.raises(ValueValidationError):
        parse_filters(
            [{"field": key, "op": "eq", "value": {"$context": "current_user"}}],
            definition,
        )


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_managed_ownership_check_does_not_erase_ordinary_author_fields(
    key: str,
) -> None:
    source = legacy_source(key)
    definition = parse_definition(source)
    omit_editable_field_settings(source, definition)
    fields = cast("dict[str, dict[str, object]]", source["fields"])
    assert fields[key]["type"] == "short_text"


def relation_decision(key: str, target: str) -> RecordDecision:
    source = legacy_source(key, "relation")
    source["relations"] = {
        "author": {"kind": "many_to_one", "sourceField": key, "target": target}
    }
    definition = parse_definition(source)
    related = parse_definition(
        {
            "formatVersion": 2,
            "key": target,
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}},
        }
    )
    return RecordDecision(
        definition,
        crm_policy(
            1,
            (
                Permission(definition.key, "*", "all"),
                Permission(target, "read", "all"),
            ),
        ),
        graph=RelationGraph([definition, related]),
        actor_id=ACTOR,
    )


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_legacy_author_relation_keeps_uuid_current_user_operand(key: str) -> None:
    current = relation_decision(key, "User")
    query = current.query_plan(
        [{"field": key, "op": "eq", "value": {"$context": "current_user"}}]
    )
    table = record_table(current.definition)
    compiled = (
        select(table.c.record_id)
        .where(
            *compile_record_filters(
                table=table, filters=query.filters, selection=query.selection
            )
        )
        .compile(dialect=dialect())
    )
    assert ACTOR in compiled.params.values()
    assert str(ACTOR) not in compiled.params.values()


@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_legacy_author_relation_cannot_treat_another_object_as_current_user(
    key: str,
) -> None:
    current = relation_decision(key, "Other")
    with pytest.raises(AccessDeniedError):
        current.query_plan(
            [{"field": key, "op": "eq", "value": {"$context": "current_user"}}]
        )


@pytest.mark.parametrize("entity", ["Group", "Role"])
@pytest.mark.parametrize("key", ["createdBy", "updatedBy"])
def test_author_names_do_not_bypass_system_field_ownership(
    entity: str, key: str
) -> None:
    catalogue = system_catalogue()
    base = next(item for item in catalogue.definitions() if item.key == entity)
    source = json.loads(base.snapshot)
    source["fields"][key] = {"type": "short_text"}
    candidate = parse_definition(source)
    with pytest.raises(DefinitionError, match="deployment migrations"):
        catalogue.validate(candidate)
