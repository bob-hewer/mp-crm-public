"""Subworkflow call signatures and matching against the selected trigger context."""

from collections.abc import Iterator
from typing import Literal
from uuid import UUID

from pydantic import Field, JsonValue, TypeAdapter

from mp_crm.core.workflows.definition import Graph, Node, Trigger, WorkflowModel
from mp_crm.core.workflows.errors import invalid
from mp_crm.core.workflows.expressions import mapping_kind
from mp_crm.core.workflows.value_types import ValueType


class InputField(WorkflowModel):
    name: str = Field(pattern=r"^[a-zA-Z_][a-zA-Z0-9_]{0,63}$")
    kind: Literal[
        "json", "short_text", "integer", "boolean", "array", "object", "record"
    ] = "json"
    object_key: str | None = Field(
        default=None, alias="objectKey", pattern=r"^[A-Z][A-Za-z0-9]{0,62}$"
    )


def input_fields(trigger: Trigger) -> list[InputField]:
    fields = TypeAdapter(list[InputField]).validate_python(
        trigger.config.get("inputs", [])
    )
    if len({field.name for field in fields}) != len(fields):
        invalid("Subworkflow input names must be unique")
    if any((field.kind == "record") != bool(field.object_key) for field in fields):
        invalid("A record input requires its CRM object")
    return fields


def input_types(trigger: Trigger) -> dict[str, ValueType]:
    if trigger.kind != "subworkflow":
        return {}
    return {
        f"input.{field.name}": ValueType(field.kind)
        for field in input_fields(trigger)
        if field.kind != "json"
    }


def call_nodes(graph: Graph) -> Iterator[Node]:
    for node in graph.nodes:
        if node.kind == "call":
            yield node
        if node.body:
            yield from call_nodes(node.body)


def target_id(config: dict[str, JsonValue]) -> UUID:
    try:
        return UUID(str(config.get("workflowId")))
    except ValueError:
        invalid("Select a workflow to call")


def signature(trigger: Trigger) -> tuple[str, str | None, JsonValue]:
    action = trigger.config.get("action")
    scope = action.get("scope", "record") if isinstance(action, dict) else None
    return trigger.kind, trigger.object_key, scope


def check_target(
    config: dict[str, JsonValue], source: Trigger, trigger: Trigger
) -> None:
    if (
        config.get("mode") == "context"
        and trigger.kind != "subworkflow"
        and signature(source) == signature(trigger)
    ):
        return
    if config.get("mode") != "inputs" or trigger.kind != "subworkflow":
        invalid("Call mode is incompatible with the selected trigger context")


def validate_call_signature(node: Node, source: Trigger, target: Trigger) -> None:
    check_target(node.config, source, target)
    if target.kind == "subworkflow":
        mapped_inputs(node.config.get("inputs", []), input_fields(target), preview=True)


def record_input(field: InputField, value: JsonValue) -> str:
    if isinstance(value, dict):
        if value.get("objectKey") != field.object_key:
            invalid(f"Input {field.name} requires a {field.object_key} record")
        value = value.get("id", value.get("recordId"))
    try:
        return str(UUID(str(value)))
    except ValueError:
        invalid(f"Input {field.name} requires a {field.object_key} record ID")


def mapped_inputs(
    rows: JsonValue, fields: list[InputField], *, preview: bool = False
) -> dict[str, JsonValue]:
    if not isinstance(rows, list):
        invalid("Subworkflow inputs must be key/value rows")
    result: dict[str, JsonValue] = {}
    dynamic_keys = False
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"key", "value"}:
            invalid("Each subworkflow argument requires a key and a value")
        if preview and mapping_kind(row["key"]):
            dynamic_keys = True
            continue
        if not isinstance(key := row.get("key"), str) or key in result:
            invalid("Subworkflow requires unique input keys")
        result[key] = row.get("value")
    names = {field.name for field in fields}
    if (
        set(result) - names
        or (not dynamic_keys and set(result) != names)
        or len(rows) != len(names)
    ):
        invalid(
            "Call arguments must match declared inputs: "
            + ", ".join(f.name for f in fields)
        )
    validate_input_values(result, fields, preview=preview)
    return result


def validate_input_values(
    result: dict[str, JsonValue], fields: list[InputField], *, preview: bool
) -> None:
    types = {
        "short_text": str,
        "integer": int,
        "boolean": bool,
        "array": list,
        "object": dict,
    }
    for field in fields:
        if field.name not in result or (preview and mapping_kind(result[field.name])):
            continue
        if field.kind == "record":
            result[field.name] = record_input(field, result[field.name])
        elif field.kind != "json" and type(result[field.name]) is not types[field.kind]:
            invalid(f"Input {field.name} requires {field.kind}")
