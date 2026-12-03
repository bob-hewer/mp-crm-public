"""Optional inverse additions preserve old drift without hiding changed contracts."""

from copy import deepcopy

import pytest

from mp_crm.core.workflows.definition import Definition
from mp_crm.core.workflows.validation_errors import WorkflowValidationError
from mp_crm.orm.workflows.schema_guard import validate_changed_workflow
from mp_crm.records.definitions import parse_definition
from tests.test_polymorphic_relation_runtime import mapping, runtime_documents


def workflow(*, valid: bool = False) -> Definition:
    return Definition.model_validate(
        {
            "name": "Legacy contract",
            "trigger": {"kind": "action", "object_key": "PolyContact"},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "create",
                        "kind": "create",
                        "label": "Create",
                        "config": {
                            "objectKey": "PolyContact",
                            "values": {"name": "Created"} if valid else {},
                        },
                    },
                ],
                "edges": [{"source": "start", "target": "create"}],
            },
        }
    )


def without_inverses() -> list[dict[str, object]]:
    documents = runtime_documents()
    mapping(mapping(documents[0]["relations"])["link"]).pop("targetEndpoints")
    mapping(documents[1]["fields"]).pop("items")
    mapping(documents[2]["fields"]).pop("services")
    return documents


@pytest.mark.parametrize("valid", [False, True])
def test_optional_inverse_addition_preserves_the_existing_workflow_contract(
    *, valid: bool
) -> None:
    validate_changed_workflow(
        workflow(valid=valid),
        tuple(map(parse_definition, without_inverses())),
        tuple(map(parse_definition, runtime_documents())),
    )


@pytest.mark.parametrize("change", ["required", "unrelated_field", "rename", "remove"])
def test_inverse_compatibility_does_not_mask_other_changes_to_drifted_objects(
    change: str,
) -> None:
    before = (
        without_inverses()
        if change in {"required", "unrelated_field"}
        else runtime_documents()
    )
    after = runtime_documents()
    if change == "required":
        mapping(mapping(after[2]["fields"])["services"])["required"] = True
    elif change == "unrelated_field":
        mapping(after[2]["fields"])["memo"] = {"type": "short_text"}
    elif change == "rename":
        mapping(after[2]["fields"])["renamed"] = mapping(after[2]["fields"]).pop(
            "services"
        )
        mapping(mapping(mapping(after[0]["relations"])["link"])["targetEndpoints"])[
            "PolyContact"
        ] = {"key": "services", "field": "renamed"}
    else:
        after = deepcopy(without_inverses())
    with pytest.raises(WorkflowValidationError, match="Required field 'name'"):
        validate_changed_workflow(
            workflow(),
            tuple(map(parse_definition, before)),
            tuple(map(parse_definition, after)),
        )
