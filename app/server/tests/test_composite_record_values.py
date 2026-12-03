from uuid import uuid4

import pytest

from mp_crm.core.access.record_values import split_record_values
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.models import ObjectDefinition
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import replacement_from_value


def _definitions(
    *, required: bool = False
) -> tuple[ObjectDefinition, ObjectDefinition]:
    target = parse_definition(
        {
            "formatVersion": 2,
            "key": "Target",
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}},
        }
    )
    source = parse_definition(
        {
            "formatVersion": 2,
            "key": "Source",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "targets": {"type": "relation_many", "required": required},
            },
            "relations": {
                "targets": {
                    "kind": "one_to_many",
                    "sourceField": "targets",
                    "target": "Target",
                }
            },
        }
    )
    return source, target


def test_record_values_split_scalar_and_relation_fields() -> None:
    source, _target = _definitions()
    record_id = uuid4()
    result = split_record_values(
        source,
        {"name": "A", "targets": [str(record_id)]},
        creating=True,
    )
    assert result.scalars == {"name": "A"}
    assert result.relations == {"targets": [str(record_id)]}


@pytest.mark.parametrize("empty", [None, "", list[str](), tuple[str, ...]()])
def test_required_relation_must_be_present_and_non_empty(empty: object) -> None:
    source, _target = _definitions(required=True)
    with pytest.raises(ValueValidationError):
        split_record_values(source, {"name": "A"}, creating=True)
    with pytest.raises(ValueValidationError):
        split_record_values(source, {"name": "A", "targets": empty}, creating=True)


def test_relation_replacement_decodes_and_deduplicates_uuid_values() -> None:
    source, target = _definitions()
    relation = RelationGraph((source, target)).endpoint("Source", "targets")
    anchor = RecordReference("Source", uuid4())
    endpoint = RelationEndpoint(relation, anchor)
    target_id = uuid4()
    replacement = replacement_from_value(endpoint, [str(target_id), str(target_id)])
    assert replacement.targets == (RecordReference("Target", target_id),)


def test_relation_replacement_rejects_wrong_wire_shape() -> None:
    source, target = _definitions()
    relation = RelationGraph((source, target)).endpoint("Source", "targets")
    endpoint = RelationEndpoint(relation, RecordReference("Source", uuid4()))
    with pytest.raises(ValueValidationError):
        replacement_from_value(endpoint, str(uuid4()))
