"""Adapt workflow identity values to the shared record-filter wire contract."""

from uuid import UUID

from pydantic import JsonValue

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.workflows.expressions import mapping_kind
from mp_crm.core.workflows.reference_types import field_type
from mp_crm.core.workflows.value_types import ValueType
from mp_crm.fields.configuration import option_keys
from mp_crm.records.field_catalogue import readable_field


def rehearse_filters(raw: JsonValue, decision: RecordDecision) -> JsonValue:
    """Keep query structure and ACL checks; only future operands get typed samples."""
    if mapping_kind(raw) is not None:
        return []
    if not isinstance(raw, list):
        return raw
    return [_sample_filter(item, decision) for item in raw]


def _sample_filter(raw: JsonValue, decision: RecordDecision) -> JsonValue:
    if not isinstance(raw, dict):
        return raw
    if "logic" in raw:
        return {**raw, "filters": rehearse_filters(raw.get("filters"), decision)}
    key = raw.get("field")
    if not isinstance(key, str) or "value" not in raw:
        return raw
    value = raw["value"]
    if mapping_kind(value) is not None:
        sample = _sample(decision, key)
        value = [sample] if raw.get("op") in {"in", "not_in"} else sample
    elif isinstance(value, list):
        value = [
            _sample(decision, key) if mapping_kind(item) is not None else item
            for item in value
        ]
    return _filter({**raw, "value": value}, decision)


def _sample(decision: RecordDecision, key: str) -> JsonValue:
    target = field_type(decision, key)
    if target.kind == "record_id":
        return str(UUID(int=1))
    if target.kind == "relation":
        return {"objectKey": target.objects[0], "recordId": str(UUID(int=1))}
    if target.kind in {"enum", "multi_enum"}:
        options = option_keys(readable_field(decision.definition, key).config)
        item = options[0] if options else "unavailable"
        return [item] if target.kind == "multi_enum" else item
    samples: dict[str, JsonValue] = {
        "integer": 1,
        "duration": 1,
        "decimal": "1",
        "currency": "1",
        "boolean": False,
        "date": "2026-01-01",
        "datetime": "2026-01-01T00:00:00Z",
        "url": "https://workflow.invalid/",
        "string_array": ["x"],
        "multi_url": ["https://workflow.invalid/"],
        "email": "workflow@example.com",
        "phone": "+12025550123",
        "multi_email": ["workflow@example.com"],
        "multi_phone": ["+12025550123"],
    }
    return samples.get(target.kind, "x")


def normalize_filters(
    raw: list[JsonValue] | None, decision: RecordDecision
) -> list[JsonValue] | None:
    if raw is None:
        return None
    return [_filter(item, decision) for item in raw]


def _filter(raw: JsonValue, decision: RecordDecision) -> JsonValue:
    if not isinstance(raw, dict):
        return raw
    children = raw.get("filters")
    if "logic" in raw and isinstance(children, list):
        return {**raw, "filters": normalize_filters(children, decision)}
    key = raw.get("field")
    if not isinstance(key, str) or "value" not in raw:
        return raw
    target = field_type(decision, key)
    if target.kind != "relation" or target.polymorphic or len(target.objects) != 1:
        return raw
    value = raw["value"]
    return {
        **raw,
        "value": [_identity(item, target) for item in value]
        if isinstance(value, list)
        else _identity(value, target),
    }


def _identity(value: JsonValue, target: ValueType) -> JsonValue:
    return (
        {"objectKey": target.objects[0], "recordId": value}
        if isinstance(value, str)
        else value
    )
