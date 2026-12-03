import pytest

from mp_crm.core.workflows.value_validation import (
    ValueType,
    check_reference,
    compatible,
)
from mp_crm.records.errors import ValueValidationError


@pytest.mark.parametrize(
    ("source", "target"),
    [
        (ValueType("short_text"), ValueType("integer")),
        (ValueType("short_text"), ValueType("decimal")),
        (ValueType("short_text"), ValueType("relation", ("WorkItem",))),
        (ValueType("record_id", ("Contact",)), ValueType("relation", ("WorkItem",))),
        (
            ValueType("relation", ("WorkItem",), many=True),
            ValueType("relation", ("WorkItem",)),
        ),
    ],
)
def test_incompatible_mapping_is_rejected(source: ValueType, target: ValueType) -> None:
    assert not compatible(source, target)
    with pytest.raises(ValueValidationError):
        check_reference(
            {"$ref": "steps.previous.value"}, target, {"steps.previous.value": source}
        )


def test_record_identity_and_exact_decimals_remain_typed() -> None:
    assert compatible(
        ValueType("record_id", ("WorkItem",)), ValueType("relation", ("WorkItem",))
    )
    assert compatible(ValueType("currency"), ValueType("decimal"))
    assert not compatible(ValueType("integer"), ValueType("decimal"))
