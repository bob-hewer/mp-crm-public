"""Bind expression codecs to executor inputs without changing published graphs."""

from collections.abc import Callable, Iterator
from dataclasses import replace

from pydantic import JsonValue

from mp_crm.calculations.errors import CalculationError
from mp_crm.core.workflows.definition import Node, references
from mp_crm.core.workflows.expressions import mapping_kind, mapping_type, reference_type
from mp_crm.core.workflows.value_types import ValueType, encode_type
from mp_crm.records.errors import fail_value


def mappings(value: JsonValue, path: str = "") -> Iterator[tuple[str, JsonValue]]:
    if mapping_kind(value) is not None:
        yield path, value
    elif isinstance(value, dict):
        for key, item in value.items():
            yield from mappings(item, f"{path}.{key}".lstrip("."))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from mappings(item, f"{path}.{index}".lstrip("."))


def node_targets(
    node: Node, field: Callable[[str], ValueType] | None
) -> dict[str, ValueType]:
    text = ValueType("short_text")
    integer = ValueType("integer")
    result: dict[str, ValueType] = dict.fromkeys(
        ("expectedVersion", "limit", "offset", "timeoutSeconds"), integer
    )
    result.update(dict.fromkeys(("url", "method", "timeZone", "crmObject"), text))
    if node.kind in {"form", "approval"}:
        result.update(
            {
                "assigneeId": ValueType("record_id", ("User",)),
                "title": text,
                "description": text,
            }
        )
    key = node.config.get("objectKey")
    if isinstance(key, str):
        result["recordId"] = ValueType("record_id", (key,))
    target = node.config.get("targetObject")
    if isinstance(target, str):
        result["targetId"] = ValueType("record_id", (target,))
    values = node.config.get("values")
    if field and isinstance(values, dict):
        result.update({f"values.{key}": field(key) for key in values})
    if field:
        _filter_targets(node.config.get("filters"), "filters", field, result)
    transition = node.config.get("taskTransition")
    if isinstance(transition, dict):
        result.update(
            {
                f"taskTransition.{key}": text
                for key in ("boardId", "stageId", "sourceBoardId", "typeId")
            }
        )
        result["taskTransition.listId"] = ValueType("record_id", ("TaskList",))
        result["taskTransition.responsibleId"] = ValueType("record_id", ("User",))
        result["taskTransition.anySource"] = ValueType("boolean")
    if node.kind == "http":
        _http_targets(node, result)
    return result


def _http_targets(node: Node, result: dict[str, ValueType]) -> None:
    text = ValueType("short_text")
    headers = node.config.get("headers")
    if isinstance(headers, dict):
        result.update({f"headers.{key}": text for key in headers})
    for name in ("headerEntries", "bodyEntries"):
        entries = node.config.get(name)
        if isinstance(entries, list):
            for index in range(len(entries)):
                result[f"{name}.{index}.key"] = text
                result[f"{name}.{index}.value"] = (
                    text if name == "headerEntries" else ValueType("json")
                )


def _filter_targets(
    raw: JsonValue,
    path: str,
    field: Callable[[str], ValueType],
    targets: dict[str, ValueType],
) -> None:
    if not isinstance(raw, list):
        return
    for index, item in enumerate(raw):
        current = f"{path}.{index}"
        if not isinstance(item, dict):
            continue
        if "logic" in item:
            _filter_targets(item.get("filters"), f"{current}.filters", field, targets)
            continue
        key = item.get("field")
        if isinstance(key, str) and "value" in item:
            target = field(key)
            operation = item.get("op")
            many = operation in {"in", "not_in"}
            # Membership tests accept one related identity even for a to-many field.
            if target.kind in {"relation", "record_id"}:
                target = replace(target, many=many)
            elif many:
                target = replace(target, many=True)
            targets[f"{current}.value"] = target
            value = item["value"]
            if isinstance(value, list):
                targets.update(
                    {
                        f"{current}.value.{offset}": replace(target, many=False)
                        for offset in range(len(value))
                    }
                )


def compile_binding(
    config: dict[str, JsonValue],
    sources: dict[str, ValueType],
    targets: dict[str, ValueType],
) -> JsonValue:
    used: dict[str, JsonValue] = {}
    bound_targets: dict[str, JsonValue] = {}
    for path, value in mappings(config):
        for reference in references(value):
            source = reference_type(reference, sources)
            if source is not None:
                used[reference] = encode_type(source)
        if path in targets:
            bound_targets[path] = encode_type(targets[path])
        elif mapping_kind(value) in {"$expr", "$template"}:
            try:
                bound_targets[path] = encode_type(mapping_type(value, sources))
            except CalculationError as error:
                fail_value(str(error))
    return {"sources": used, "targets": bound_targets}
