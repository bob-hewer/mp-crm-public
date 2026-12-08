"""Side-effect-free node rehearsal using the executors' current input contracts.

Symbolic references stand for future data, not fabricated successful effects.
Every node is visited, including both condition branches and foreach bodies.
"""

from collections.abc import Callable

from pydantic import JsonValue, ValidationError

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_values import relation_value_errors
from mp_crm.core.config import Settings
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.workflows.definition import Node
from mp_crm.core.workflows.errors import WorkflowConfigurationError
from mp_crm.core.workflows.filter_values import rehearse_filters
from mp_crm.core.workflows.form_templates import prepare_form
from mp_crm.core.workflows.http_models import build_http_step
from mp_crm.core.workflows.http_validation import prepare_http_request
from mp_crm.core.workflows.machine import MAX_ITERATIONS
from mp_crm.core.workflows.mock_arguments import mock_arguments
from mp_crm.core.workflows.record_effects import RecordStep
from mp_crm.core.workflows.relation_effects import RelationStep
from mp_crm.core.workflows.validation_errors import settings_errors
from mp_crm.core.workflows.values import condition, symbolic
from mp_crm.records.errors import (
    LocalizedValidationError,
    RecordError,
    RequiredFieldError,
    fail_value,
)
from mp_crm.records.field_rules import rule_value_errors
from mp_crm.records.value_preparation import prepare_create_values
from mp_crm.records.write_access import RecordWriteAccess


def capture(errors: list[str], operation: Callable[[], object]) -> None:
    try:
        operation()
    except ValidationError as error:
        errors.extend(settings_errors(error))
    except (RecordError, ExecutionValidationError) as error:
        errors.append(str(error))
    except AccessDeniedError:
        errors.append("The execution account does not have the required access")
    except WorkflowConfigurationError as error:
        errors.append(str(error))


def rehearse_node(
    node: Node,
    decisions: dict[str, RecordDecision],
    settings: Settings,
    messages: list[LocalizedValidationError] | None = None,
) -> tuple[str, ...]:
    errors: list[str] = []
    config = mock_arguments(node.config)
    key = node.config.get("objectKey")
    if node.kind in {
        "create",
        "read",
        "update",
        "delete",
        "restore",
        "relate",
        "unrelate",
    }:
        if not isinstance(key, str) or not key:
            return ("Select a literal objectKey",)
        if key not in decisions:
            return (f"Object '{key}' is unavailable to the execution account",)
        errors.extend(rehearse_record(node, config, decisions[key], messages))
    else:
        errors.extend(rehearse_auxiliary(node, config, settings))
    return tuple(dict.fromkeys(errors))


def rehearse_auxiliary(
    node: Node, config: dict[str, JsonValue], settings: Settings
) -> tuple[str, ...]:
    errors: list[str] = []
    if node.kind in {"approval", "form"}:
        capture(errors, lambda: prepare_form(node))
    elif node.kind == "http":

        def http() -> None:
            step = build_http_step(config)
            # A dynamic URL still has its origin checked by the real transport.
            if symbolic(node.config.get("url")):
                origins = ("https://workflow.invalid",)
            else:
                origins = settings.workflow_http_origins
            prepare_http_request(step, frozenset(origins), "workflow-validation")

        capture(errors, http)
    elif node.kind == "condition":
        capture(errors, lambda: condition(config))
    elif node.kind == "foreach":
        if set(config) - {"items"}:
            errors.append("Foreach accepts only items")
        items = config.get("items")
        if not isinstance(items, list) or len(items) > MAX_ITERATIONS:
            errors.append("Foreach needs a bounded array (at most 500 items)")
        if node.body is None:
            errors.append("Foreach requires a body graph")
    return tuple(dict.fromkeys(errors))


def rehearse_record(
    node: Node,
    config: dict[str, JsonValue],
    decision: RecordDecision,
    messages: list[LocalizedValidationError] | None = None,
) -> tuple[str, ...]:
    errors: list[str] = []
    if node.kind in {"relate", "unrelate"}:
        capture(errors, lambda: rehearse_relation(config, decision))
        return tuple(errors)
    capture(errors, lambda: RecordStep.model_validate(config))
    action = node.kind
    if action in ("create", "read", "update", "delete", "restore"):
        capture(errors, lambda selected=action: decision.require(selected))
    if node.kind in {"update", "delete", "restore"} and not node.config.get("recordId"):
        errors.append("Update/delete nodes require a recordId")
    if node.kind in {"create", "update"}:
        errors.extend(rehearse_record_values(node, decision, messages))
    elif node.kind == "read":
        capture(
            errors,
            lambda: decision.parse_query(
                rehearse_filters(node.config.get("filters"), decision),
                str(node.config["sortField"])
                if node.config.get("sortField") is not None
                else None,
            ),
        )
    return tuple(errors)


def rehearse_record_values(
    node: Node,
    decision: RecordDecision,
    messages: list[LocalizedValidationError] | None = None,
) -> tuple[str, ...]:
    raw = node.config.get("values", {})
    if not isinstance(raw, dict):
        return ("Record values must be an object",)
    errors: list[str] = []
    definition = decision.definition
    errors.extend(
        str(error)
        for error in relation_value_errors(
            definition, dict(raw), creating=node.kind == "create"
        )
    )
    if definition.persistence != "physical":
        errors.append("System records require their domain commands")
    for key in raw:

        def check(name: str = key) -> None:
            field = definition.field(name)
            RecordWriteAccess().check(definition, node.kind, {name: raw[name]})
            action = "create" if node.kind == "create" else "update"
            if not decision.field_writable(field.key, action):
                fail_value(f"Field '{name}' cannot be written during {action}")

        capture(errors, check)
    if node.kind != "create":
        return tuple(errors)
    scalars: dict[str, object] = {
        key: value
        for key, value in raw.items()
        if any(
            field.key == key and field.type not in {"relation", "relation_many"}
            for field in definition.fields
        )
    }
    unresolved = frozenset(key for key, value in raw.items() if symbolic(value))
    required = frozenset(
        field.key
        for field in definition.fields
        if field.potentially_editable and decision.field_writable(field.key, "create")
    ) | {definition.title_field}
    prepared = prepare_create_values(
        definition, scalars, required, unresolved=unresolved
    )
    failures = prepared.errors or rule_value_errors(
        definition,
        prepared.values,
        {
            key: prepared.values[key]
            for key in scalars
            if key not in unresolved and key in prepared.values
        },
        required_fields=required,
        unresolved=unresolved,
        relation_values=raw,
    )
    errors.extend(str(error) for error in failures)
    if messages is not None:
        messages.extend(
            LocalizedValidationError(
                "workflowValidationRequiredField",
                str(error),
                node.label,
                node.id,
                definition.key,
                error.field,
            )
            for error in failures
            if isinstance(error, RequiredFieldError)
        )
    return tuple(errors)


def rehearse_relation(config: dict[str, JsonValue], decision: RecordDecision) -> None:
    step = RelationStep.model_validate(config)
    if decision.graph is None:
        fail_value("Relation metadata is unavailable")
    relation = decision.graph.get(
        step.source_object or step.object_key, step.relation_key
    )
    anchor = (
        tuple(item.key for item in relation.targets)
        if step.reverse
        else (relation.source.key,)
    )
    targets = (
        (relation.source.key,)
        if step.reverse
        else tuple(item.key for item in relation.targets)
    )
    if step.object_key not in anchor or step.target_object not in targets:
        fail_value("Relation object/target does not match its current metadata")
