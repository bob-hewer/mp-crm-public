"""Rehearsal parity, aggregation and safe diagnostics for future inputs."""

import pytest
from pydantic import ValidationError

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import PolicyState
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.workflows.definition import Node
from mp_crm.core.workflows.dry_run import mock_arguments, rehearse_record_values
from mp_crm.core.workflows.http_models import HttpStep
from mp_crm.core.workflows.http_validation import prepare_http_request
from mp_crm.core.workflows.validation_errors import WorkflowStepError
from mp_crm.core.workflows.values import condition
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import LocalizedValidationError, ValueValidationError
from mp_crm.workers.failures import failure_message, failure_outcome


def test_rehearsal_collects_required_relations_and_conditional_fields() -> None:
    required = {"required": [{"field": "flag", "op": "eq", "value": True}]}
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "Example",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "flag": {"type": "boolean"},
                "first": {"type": "short_text", "rules": required},
                "second": {"type": "short_text", "rules": required},
                "targets": {"type": "relation_many", "required": True},
                "parent": {"type": "relation", "rules": required},
            },
            "relations": {
                "targets": {
                    "kind": "one_to_many",
                    "sourceField": "targets",
                    "target": "Example",
                },
                "parent": {
                    "kind": "many_to_one",
                    "sourceField": "parent",
                    "target": "Example",
                },
            },
        }
    )
    decision = RecordDecision(definition, PolicyState(1, ()), administrator=True)
    node = Node(
        id="create",
        kind="create",
        label="Create",
        config={"objectKey": "Example", "values": {"name": "Example", "flag": True}},
    )
    messages: list[LocalizedValidationError] = []
    errors = rehearse_record_values(node, decision, messages)
    assert "Required relation field 'targets' is missing" in errors
    assert "Required field 'first' is missing under its current rule" in errors
    assert "Required field 'second' is missing under its current rule" in errors
    assert (
        "Required relation field 'parent' is missing under its current rule" in errors
    )
    assert [message.message_details() for message in messages] == [
        {
            "key": "workflowValidationRequiredField",
            "values": ["Create", "create", "Example", field],
            "row": None,
            "field": None,
        }
        for field in ("first", "second", "parent")
    ]
    symbolic = node.model_copy(
        update={
            "config": {
                "objectKey": "Example",
                "values": {
                    "name": "Example",
                    "flag": {"$ref": "input.flag"},
                    "targets": {"$ref": "input.targets"},
                },
            }
        }
    )
    assert rehearse_record_values(symbolic, decision) == ()


def test_mock_conditions_do_not_reject_dynamic_collections() -> None:
    config = mock_arguments(
        {"operator": "contains", "left": {"$ref": "input.items"}, "right": "value"}
    )
    assert condition(config) is False


def test_failure_diagnostics_do_not_expose_inputs_or_internal_exceptions() -> None:
    private_input = "sensitive-value-must-not-leak"
    with pytest.raises(ValidationError) as failure:
        HttpStep.model_validate(
            {"url": "https://example.test", "method": private_input}
        )
    assert private_input not in failure_message(failure.value)
    assert "method" in failure_message(failure.value)
    assert private_input not in failure_message(RuntimeError(private_input))
    assert private_input not in failure_message(ValueError(private_input))


def test_contextual_failure_preserves_original_classification() -> None:
    node = Node(id="create", kind="create", label="Create")
    original = ValueValidationError("Required field 'status' is missing")
    error = WorkflowStepError(node, original, str(original))
    assert failure_outcome(error) == ("validation_failed", False)
    assert 'Step "Create" [create]' in failure_message(error)
    assert "Required field 'status'" in failure_message(error)


@pytest.mark.parametrize(
    "url",
    ["ftp://example.test/path", "https://example.test:bad", "mailto:user@example.test"],
)
def test_invalid_http_url_has_safe_validation_message(url: str) -> None:
    with pytest.raises(ExecutionValidationError) as failure:
        prepare_http_request(HttpStep(url=url), frozenset(), "validation")
    assert str(failure.value)
    assert url not in str(failure.value)
