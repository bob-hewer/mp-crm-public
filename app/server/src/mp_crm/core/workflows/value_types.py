"""Workflow value identities survive expression inference and durable binding."""

from dataclasses import dataclass, replace

from pydantic import JsonValue

from mp_crm.calculations.numeric import MAX_PRECISION
from mp_crm.records.errors import fail_value


@dataclass(frozen=True)
class ValueType:
    kind: str
    objects: tuple[str, ...] = ()
    many: bool = False
    polymorphic: bool = False
    precision: int | None = None
    columns: tuple[tuple[str, "ValueType"], ...] = ()


ARRAY_ELEMENTS = {
    "string_array": "short_text",
    "multi_enum": "enum",
    "multi_url": "url",
    "multi_email": "email",
    "multi_phone": "phone",
}


def compatible(source: ValueType, target: ValueType) -> bool:
    if target.kind == "json":
        return True
    if target.many and not source.many and source.kind in ARRAY_ELEMENTS:
        source = replace(source, kind=ARRAY_ELEMENTS[source.kind], many=True)
    if source.many != target.many:
        return False
    if target.kind in {"relation", "record_id"}:
        return (
            source.kind in {"relation", "record_id"}
            and source.polymorphic == target.polymorphic
            and bool(source.objects)
            and set(source.objects) <= set(target.objects)
        )
    aliases = {
        "short_text": "text",
        "long_text": "text",
        "url": "text",
        "email": "text",
        "phone": "text",
        "string_array": "text_array",
        "multi_url": "text_array",
        "multi_email": "text_array",
        "multi_phone": "text_array",
        "currency": "decimal",
        "choice": "enum",
    }
    return aliases.get(source.kind, source.kind) == aliases.get(
        target.kind, target.kind
    )


def encode_type(value: ValueType) -> JsonValue:
    return {
        "kind": value.kind,
        "objects": list(value.objects),
        "many": value.many,
        "polymorphic": value.polymorphic,
        "precision": value.precision,
    }


def decode_type(value: JsonValue) -> ValueType:
    if not isinstance(value, dict) or not isinstance(value.get("kind"), str):
        return fail_value("Invalid workflow value binding")
    objects = value.get("objects", [])
    precision = value.get("precision")
    if (
        not isinstance(objects, list)
        or any(not isinstance(item, str) for item in objects)
        or (
            precision is not None
            and (type(precision) is not int or not 0 <= precision <= MAX_PRECISION)
        )
    ):
        return fail_value("Invalid workflow value binding")
    return ValueType(
        str(value["kind"]),
        tuple(str(item) for item in objects),
        value.get("many") is True,
        value.get("polymorphic") is True,
        precision if isinstance(precision, int) else None,
    )
