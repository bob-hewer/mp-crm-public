"""Bind condition codecs from proven reference types, without rewriting versions."""

from collections.abc import Mapping

from pydantic import JsonValue

from mp_crm.calculations.errors import CalculationError
from mp_crm.core.workflows.expressions import mapping_kind, mapping_type
from mp_crm.core.workflows.value_types import ValueType
from mp_crm.core.workflows.values import condition
from mp_crm.records.errors import fail_value

_NUMBERS = {"integer", "duration", "decimal", "currency", "number"}
_TYPED = _NUMBERS | {"date", "datetime"}
_SAMPLES: dict[str, JsonValue] = {
    "decimal": "0",
    "currency": "0",
    "integer": 0,
    "duration": 0,
    "date": "2026-01-01",
    "datetime": "2026-01-01T00:00:00Z",
    "boolean": False,
    "short_text": "",
    "long_text": "",
    "uuid": "00000000-0000-4000-8000-000000000000",
    "auto_number": "000001",
    "url": "",
    "enum": "",
    "multi_enum": [],
    "string_array": [],
    "multi_url": [],
    "email": "workflow@example.com",
    "phone": "+12025550123",
    "multi_email": [],
    "multi_phone": [],
    "relation_many": [],
}


def bind_condition(
    config: dict[str, JsonValue], sources: Mapping[str, str | ValueType]
) -> str:
    types = {
        path: value if isinstance(value, ValueType) else ValueType(value)
        for path, value in sources.items()
    }
    kinds: dict[str, str | None] = {}
    samples = dict(config)
    for key in ("left", "right"):
        raw = config.get(key)
        reference = (
            raw.get("$ref") if isinstance(raw, dict) and set(raw) == {"$ref"} else None
        )
        source = types.get(reference) if isinstance(reference, str) else None
        kind = source.kind if source else None
        if mapping_kind(raw) in {"$expr", "$template"}:
            try:
                kind = mapping_type(raw, types).kind
            except CalculationError as error:
                fail_value(str(error))
        kinds[key] = kind
        if reference is not None or mapping_kind(raw) in {"$expr", "$template"}:
            samples[key] = _SAMPLES.get(
                kind or "",
                [] if key == "left" and config.get("operator") == "contains" else 0,
            )
    operation = config.get("operator")
    known = {kind for kind in kinds.values() if kind is not None}
    if operation in {"exists", "contains"}:
        condition(samples)
        return "json"
    typed = known & _TYPED
    if typed:
        if known <= _NUMBERS:
            selected = "decimal"
        elif len(known) == 1 and known <= {"date", "datetime"}:
            selected = next(iter(known))
        else:
            fail_value("Incompatible condition operand types")
        condition(samples, selected)
        return selected
    if operation in {"gt", "gte", "lt", "lte"} and known:
        fail_value("Ordered condition requires numeric, date or datetime operands")
    condition(samples)
    return "json"
