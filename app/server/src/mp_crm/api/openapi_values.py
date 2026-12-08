"""Pure OpenAPI schemas from the already authorized runtime field projection."""

from copy import deepcopy
from typing import cast

from mp_crm.api.auth_schemas import HydratedRecordResponse
from mp_crm.core.contracts.value_shapes import is_object_array
from mp_crm.records.field_catalogue import ENVELOPE_KEYS


def _nonnull(schema: dict[str, object]) -> dict[str, object]:
    result = deepcopy(schema)
    alternatives = result.get("anyOf")
    if is_object_array(alternatives):
        allowed = [
            item
            for item in cast("list[dict[str, object]]", alternatives)
            if item.get("type") != "null"
        ]
        result["anyOf"] = allowed
    kind = result.get("type")
    if is_object_array(kind):
        result["type"] = [item for item in kind if item != "null"]
    return result


def _reference_schema() -> dict[str, object]:
    return {
        "type": "object",
        "properties": {
            "objectKey": {"type": "string"},
            "recordId": {"type": "string", "format": "uuid"},
        },
        "required": ["objectKey", "recordId"],
        "additionalProperties": False,
    }


def query_schema(
    fields: list[dict[str, object]], *, pagination: bool
) -> dict[str, object]:
    alternatives: list[dict[str, object]] = []
    sortable: list[str] = []
    for field in fields:
        if field.get("sortable") is True:
            sortable.append(str(field["key"]))
        for operator in cast("list[str]", field.get("filterOperators", [])):
            properties: dict[str, object] = {
                "field": {"const": field["key"]},
                "op": {"const": operator},
            }
            required = ["field", "op"]
            if operator not in {"is_null", "is_not_null"}:
                value = (
                    _reference_schema()
                    if operator in {"has", "not_has"}
                    or field.get("type") in {"relation", "relation_many"}
                    else _nonnull(cast("dict[str, object]", field["valueSchema"]))
                )
                properties["value"] = (
                    {"type": "array", "items": value, "maxItems": 100}
                    if operator in {"in", "not_in"}
                    else value
                )
                required.append("value")
            alternatives.append(
                {
                    "type": "object",
                    "properties": properties,
                    "required": required,
                    "additionalProperties": False,
                }
            )
    items: object = {"oneOf": alternatives} if alternatives else False
    # The shared parser accepts at most four nested groups. Preserve that same
    # bound instead of advertising only one level of the filter language.
    for _ in range(4):
        group = {
            "type": "object",
            "properties": {
                "logic": {"enum": ["and", "or"]},
                "filters": {
                    "type": "array",
                    "items": items,
                    "minItems": 1,
                    "maxItems": 20,
                },
            },
            "required": ["logic", "filters"],
            "additionalProperties": False,
        }
        items = {"oneOf": [*deepcopy(alternatives), group]} if alternatives else False
    properties = {
        "filters": {
            "anyOf": [
                {"type": "null"},
                {"type": "array", "items": items, "maxItems": 20},
            ]
        },
    }
    if pagination:
        properties.update(
            {
                "search": {
                    "anyOf": [
                        {"type": "string", "maxLength": 200},
                        {"type": "null"},
                    ]
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 100,
                    "default": 50,
                },
                "offset": {"type": "integer", "minimum": 0, "default": 0},
                "sortField": {"enum": [None, *sortable]},
                "sortDirection": {"enum": ["asc", "desc"], "default": "asc"},
            }
        )
    result: dict[str, object] = {
        "type": "object",
        "properties": properties,
        "additionalProperties": False,
    }
    if pagination:
        result["allOf"] = [
            {
                "if": {"properties": {"sortField": {"type": "null"}}},
                "then": {"properties": {"sortDirection": {"const": "asc"}}},
            }
        ]
    return result


def record_schema(
    key: str, values: dict[str, object], envelope_fields: frozenset[str]
) -> dict[str, object]:
    schema = HydratedRecordResponse.model_json_schema(
        by_alias=True, ref_template="#/components/schemas/{model}"
    )
    # Referenced envelope schemas already belong to the generated route document.
    schema.pop("$defs", None)
    properties = cast("dict[str, object]", schema["properties"])
    properties["objectKey"] = {"type": "string", "const": key}
    properties["values"] = deepcopy(values)
    for name in ENVELOPE_KEYS:
        if name not in envelope_fields:
            properties.pop(name, None)
        else:
            cast("list[str]", schema["required"]).append(name)
    schema["additionalProperties"] = False
    return schema
