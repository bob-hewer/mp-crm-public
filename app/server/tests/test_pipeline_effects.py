"""Typed assignments reuse ordinary codecs and canonical relation replacement."""

from datetime import UTC, datetime
from uuid import uuid4

import pytest
from pydantic import ValidationError

from mp_crm.pipelines.effects import entry_effects, validate_effects
from mp_crm.pipelines.models import PipelineConfiguration, Requirements
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError
from mp_crm.relations.graph import RelationGraph


def test_effect_shape_is_discriminated_bounded_and_unique_per_scope() -> None:
    for effects in (
        [{"field": "name", "kind": "script", "value": "evil"}],
        [{"field": "name", "kind": "clear", "value": "ignored"}],
        [{"field": "name", "kind": "set"}],
    ):
        with pytest.raises(ValidationError):
            Requirements.model_validate({"effects": effects})
    with pytest.raises(ValueValidationError, match="unique"):
        Requirements.model_validate(
            {
                "effects": [
                    {"field": "name", "kind": "clear"},
                    {"field": "name", "kind": "set", "value": "X"},
                ]
            }
        )


def test_effect_sources_share_one_clock_and_narrow_transition_overrides() -> None:
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "Effects",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "at": {"type": "datetime"},
                "on": {"type": "date"},
                "tags": {"type": "string_array"},
                "owner": {"type": "relation"},
            },
        }
    )
    stage = Requirements.model_validate(
        {
            "effects": [
                {"field": "name", "kind": "set", "value": "Stage"},
                {"field": "at", "kind": "now"},
                {"field": "on", "kind": "now"},
                {"field": "owner", "kind": "actor"},
                {"field": "tags", "kind": "clear"},
            ]
        }
    )
    transition = Requirements.model_validate(
        {"effects": [{"field": "name", "kind": "set", "value": "Transition"}]}
    )
    actor = uuid4()
    assert entry_effects(
        (stage, transition), definition, datetime(2030, 1, 2, tzinfo=UTC), actor
    ) == {
        "name": "Transition",
        "at": "2030-01-02T00:00:00Z",
        "on": "2030-01-02",
        "owner": str(actor),
        "tags": [],
    }


def test_effect_literal_and_target_validation_uses_normal_codecs() -> None:
    user = parse_definition(
        {
            "formatVersion": 2,
            "key": "User",
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}},
        }
    )
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "Effects",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "amount": {"type": "integer"},
                "owner": {"type": "relation"},
            },
            "relations": {
                "owner": {
                    "kind": "many_to_one",
                    "sourceField": "owner",
                    "target": "User",
                }
            },
        }
    )
    graph = RelationGraph((user, definition))
    config = PipelineConfiguration()
    for effect in (
        {"field": "amount", "kind": "now"},
        {"field": "amount", "kind": "actor"},
        {"field": "amount", "kind": "set", "value": "not an integer"},
        {"field": "owner", "kind": "set", "value": "not a UUID"},
    ):
        with pytest.raises(ValueValidationError):
            validate_effects(
                Requirements.model_validate({"effects": [effect]}),
                definition,
                config,
                graph,
            )
    validate_effects(
        Requirements.model_validate({"effects": [{"field": "owner", "kind": "actor"}]}),
        definition,
        config,
        graph,
    )


@pytest.mark.parametrize(
    ("instant", "zone", "expected_date"),
    [
        ("2030-01-01T21:30:00+00:00", "Europe/Moscow", "2030-01-02"),
        ("2030-01-02T02:30:00+00:00", "America/New_York", "2030-01-01"),
    ],
)
def test_now_date_uses_operation_zone_and_datetime_preserves_instant(
    instant: str, zone: str, expected_date: str
) -> None:
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "Effects",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "at": {"type": "datetime"},
                "on": {"type": "date"},
            },
        }
    )
    requirements = Requirements.model_validate(
        {
            "effects": [
                {"field": "at", "kind": "now"},
                {"field": "on", "kind": "now"},
            ]
        }
    )
    assert entry_effects(
        (requirements,), definition, datetime.fromisoformat(instant), None, zone
    ) == {"at": instant.replace("+00:00", "Z"), "on": expected_date}
