from mp_crm.core.workflows.event_settings import EventSettings
from mp_crm.records.definitions import parse_definition
from mp_crm.relations.models import relation_identity
from tests.execution_support import document


def test_fields_any_all_and_snapshot_filter_groups() -> None:
    definition = parse_definition(document())
    details: dict[str, object] = {
        "changedFields": ["name"],
        "after": {"values": {"name": "Match", "quantity": 2}},
    }
    settings = EventSettings.model_validate(
        {
            "fields": ["name", "quantity"],
            "filters": [
                {
                    "logic": "or",
                    "filters": [
                        {"field": "quantity", "op": "gte", "value": 3},
                        {"field": "name", "op": "contains", "value": "MATCH"},
                    ],
                }
            ],
        }
    )
    assert settings.matches(details, definition)
    assert not settings.model_copy(update={"field_mode": "all"}).matches(
        details, definition
    )
    assert not settings.matches({**details, "changedFields": []}, definition)
    assert not settings.matches({"changedFields": ["name"]}, definition)


def test_filter_null_does_not_match_negative_comparison() -> None:
    definition = parse_definition(document())
    details: dict[str, object] = {
        "before": {"values": {"name": "Removed", "quantity": None}}
    }
    settings = EventSettings.model_validate(
        {"filters": [{"field": "quantity", "op": "ne", "value": 1}]}
    )
    assert not settings.matches(details, definition)
    settings = EventSettings.model_validate(
        {"filters": [{"field": "quantity", "op": "is_null"}]}
    )
    assert settings.matches(details, definition)


def test_portable_relation_selection_matches_only_the_local_edge() -> None:
    source, target = (parse_definition(document()) for _ in range(2))
    settings = EventSettings(relation_key="owner")
    for owner, key, expected in (
        (source, "owner", False),
        (target, "other", False),
        (target, "owner", True),
    ):
        details: dict[str, object] = {
            "relationId": str(relation_identity(owner.id, key))
        }
        assert settings.matches(details, target) is expected
