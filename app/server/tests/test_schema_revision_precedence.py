"""A losing publication must report stale revision, not inferred field removal."""

import json
from dataclasses import replace
from uuid import uuid4

import pytest

from mp_crm.records.errors import DefinitionError, VersionConflictError
from mp_crm.records.models import FieldDefinition, ObjectDefinition
from mp_crm.records.schema_plan import prepare_plan, source_digest
from mp_crm.records.system_catalogue import SystemCatalogue

ENTITY = "RevisionExample"
TABLES = {"record_RevisionExample"}


def _definition(extra: str | None = None) -> ObjectDefinition:
    name = FieldDefinition(
        uuid4(),
        "name",
        "short_text",
        required=True,
        has_default=False,
        default=None,
    )
    fields = (name,)
    document: dict[str, object] = {"name": {"type": "short_text", "required": True}}
    if extra is not None:
        fields += (
            FieldDefinition(
                uuid4(),
                extra,
                "integer",
                required=False,
                has_default=False,
                default=None,
            ),
        )
        document[extra] = {"type": "integer"}
    source = {
        "formatVersion": 2,
        "key": ENTITY,
        "persistence": "physical",
        "titleField": "name",
        "fields": document,
    }
    return ObjectDefinition(uuid4(), ENTITY, "name", fields, json.dumps(source))


def test_stale_revision_wins_over_candidate_removing_winners_field() -> None:
    original = _definition()
    revision = source_digest((original,))
    winner = prepare_plan(
        (original,), (_definition("first"),), TABLES, SystemCatalogue()
    ).candidates
    with pytest.raises(VersionConflictError):
        prepare_plan(
            winner,
            (_definition("second"),),
            TABLES,
            SystemCatalogue(),
            expected_revision=revision,
        )


def test_current_revision_does_not_allow_field_removal() -> None:
    existing = (_definition("first"),)
    with pytest.raises(DefinitionError):
        prepare_plan(
            existing,
            (_definition("second"),),
            TABLES,
            SystemCatalogue(),
            expected_revision=source_digest(existing),
        )


def test_unguarded_plan_still_rejects_destructive_candidate() -> None:
    with pytest.raises(DefinitionError):
        prepare_plan(
            (_definition("first"),),
            (_definition("second"),),
            TABLES,
            SystemCatalogue(),
        )


def test_stale_revision_is_checked_even_when_proposed_state_is_noop() -> None:
    existing = (_definition("first"),)
    with pytest.raises(VersionConflictError):
        prepare_plan(
            existing,
            existing,
            TABLES,
            SystemCatalogue(),
            expected_revision=source_digest((_definition(),)),
        )


def test_current_revision_permits_addition_and_preserves_identity() -> None:
    original = _definition()
    plan = prepare_plan(
        (original,),
        (_definition("first"),),
        TABLES,
        SystemCatalogue(),
        expected_revision=source_digest((original,)),
    )
    current = plan.candidates[0]
    assert current.id == original.id
    assert current.field("name").id == original.field("name").id
    assert {field.key for field in current.fields} == {"name", "first"}


def test_empty_registry_revision_can_guard_first_publication() -> None:
    requested = _definition()
    plan = prepare_plan(
        (), (requested,), set(), SystemCatalogue(), expected_revision=source_digest(())
    )
    assert plan.new == (requested,)


def test_stale_revision_precedes_semantic_validation_of_new_source() -> None:
    existing = (_definition("first"),)
    invalid = replace(existing[0], persistence="system")
    with pytest.raises(VersionConflictError):
        prepare_plan(
            existing,
            (invalid,),
            TABLES,
            SystemCatalogue(),
            expected_revision=source_digest(()),
        )
    with pytest.raises(DefinitionError):
        prepare_plan(
            existing,
            (invalid,),
            TABLES,
            SystemCatalogue(),
            expected_revision=source_digest(existing),
        )
