import pytest
from pydantic import JsonValue, ValidationError

from mp_crm.core.workflows.human_models import HumanSpec
from mp_crm.records.errors import LocalizedValidationError, ValueValidationError


@pytest.mark.parametrize("value", [True, "12", [], {}])
def test_number_rejects_coercion(value: JsonValue) -> None:
    spec = HumanSpec.model_validate(
        {"title": "Number", "fields": [{"key": "n", "label": "N", "kind": "number"}]}
    )
    with pytest.raises(ValueValidationError):
        spec.reply("form", {"n": value})


def test_required_boolean_accepts_false_and_choice_checks_membership() -> None:
    spec = HumanSpec.model_validate(
        {
            "title": "Form",
            "fields": [
                {"key": "flag", "label": "Flag", "kind": "boolean"},
                {
                    "key": "choice",
                    "label": "Choice",
                    "kind": "choice",
                    "options": ["A", "B"],
                },
            ],
        }
    )
    assert spec.reply("form", {"flag": False, "choice": "A"})["flag"] is False
    invalid: list[dict[str, JsonValue]] = [
        {"flag": False},
        {"flag": False, "choice": "C"},
        {"flag": "false", "choice": "A"},
    ]
    for reply in invalid:
        with pytest.raises(ValueValidationError):
            spec.reply("form", reply)


def test_required_human_field_preserves_the_authored_label_and_diagnostic() -> None:
    spec = HumanSpec.model_validate(
        {"title": "Review", "fields": [{"key": "answer", "label": "Ответ заказчика"}]}
    )
    with pytest.raises(
        LocalizedValidationError, match="Field answer is required"
    ) as rejected:
        spec.reply("form", {})
    assert rejected.value.message_details() == {
        "key": "apiValidationHumanRequired",
        "values": ["Ответ заказчика"],
        "row": None,
        "field": None,
    }


@pytest.mark.parametrize(
    ("kind", "value"),
    [
        ("integer", "12"),
        ("integer", ""),
        ("integer", True),
        ("decimal", 12),
        ("date", "tomorrow"),
        ("relation", "not-a-record"),
    ],
)
def test_standard_human_fields_reject_incompatible_values(
    kind: str, value: JsonValue
) -> None:
    spec = HumanSpec.model_validate(
        {
            "title": "Review",
            "fields": [
                {
                    "key": "answer",
                    "label": "Answer",
                    "kind": kind,
                    **({"allowedObjects": ["WorkItem"]} if kind == "relation" else {}),
                }
            ],
        }
    )
    with pytest.raises(ValueValidationError):
        spec.reply("approval", {"approved": True, "answer": value})


def test_approval_only_accepts_outcomes_declared_by_workflow() -> None:
    spec = HumanSpec.model_validate(
        {
            "title": "Confirm transfer",
            "approvalChoices": [{"label": "Confirm", "approved": True}],
        }
    )
    with pytest.raises(ValueValidationError, match="not allowed"):
        spec.reply("approval", {"approved": False})
    assert spec.reply("approval", {"approved": True}) == {
        "approved": True,
        "comment": "",
    }


def test_approval_accepts_typed_fields_and_limits_relation_entities() -> None:
    record = "00000000-0000-4000-8000-000000000001"
    spec = HumanSpec.model_validate(
        {
            "title": "Review",
            "fields": [
                {"key": "count", "label": "Count", "kind": "integer"},
                {"key": "date", "label": "Date", "kind": "date"},
                {
                    "key": "record",
                    "label": "Record",
                    "kind": "relation",
                    "allowedObjects": ["WorkItem", "Contact"],
                },
            ],
        }
    )
    reply: dict[str, JsonValue] = {
        "approved": True,
        "count": 2,
        "date": "2026-09-25",
        "record": {"objectKey": "WorkItem", "recordId": record},
    }
    assert spec.reply("approval", reply)["record"] == reply["record"]
    with pytest.raises(ValueValidationError):
        spec.reply(
            "approval", {**reply, "record": {"objectKey": "Secret", "recordId": record}}
        )


@pytest.mark.parametrize("count", [0, 5])
def test_collection_column_count_is_bounded(count: int) -> None:
    with pytest.raises((ValueValidationError, ValidationError)):
        HumanSpec.model_validate(
            {
                "title": "Rows",
                "fields": [
                    {
                        "key": "rows",
                        "label": "Rows",
                        "kind": "collection",
                        "columns": [
                            {"key": f"c{i}", "label": "Column"} for i in range(count)
                        ],
                    }
                ],
            }
        )


def test_collection_validates_each_row_and_preserves_false() -> None:
    spec = HumanSpec.model_validate(
        {
            "title": "Rows",
            "fields": [
                {
                    "key": "rows",
                    "label": "Rows",
                    "kind": "collection",
                    "columns": [
                        {"key": "flag", "label": "Enabled", "kind": "boolean"},
                        {"key": "number", "label": "Number", "kind": "integer"},
                    ],
                }
            ],
        }
    )
    reply: dict[str, JsonValue] = {
        "rows": [{"flag": False, "number": 0}, {"flag": True, "number": 2}]
    }
    assert spec.reply("form", reply) == reply
    invalid_rows: list[JsonValue] = [
        [],
        [{}],
        [{"flag": False, "number": "2"}],
        [{"flag": False, "number": 1, "extra": 2}],
    ]
    for invalid in invalid_rows:
        with pytest.raises(ValueValidationError):
            spec.reply("form", {"rows": invalid})


def test_approval_delivery_requires_a_crm_task() -> None:
    assert HumanSpec.for_step("approval", {"title": "Sign"}).delivery == "task"
    with pytest.raises(ValueValidationError, match="Approvals require"):
        HumanSpec.for_step("approval", {"title": "Sign", "delivery": "inline"})
