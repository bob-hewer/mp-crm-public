"""Condition semantics supplied by field implementations, independent of storage.

Extensions register here alongside their codecs and field capabilities.
"""

from dataclasses import dataclass

from mp_crm.fields.catalogue import TEXT_TYPES


@dataclass(frozen=True, slots=True)
class ConditionType:
    family: str
    accepts: frozenset[str]
    ordered: bool = False
    text: bool = False
    element_type: str | None = None


class ConditionTypes:
    def __init__(self) -> None:
        self._types: dict[str, ConditionType] = {}

    def register(self, key: str, adapter: ConditionType) -> None:
        if key in self._types:
            message = f"Condition type already registered: {key}"
            raise ValueError(message)
        self._types[key] = adapter

    def get(self, key: str) -> ConditionType | None:
        return self._types.get(key)

    def compatible(self, target: str, source: str, *, collection: bool = False) -> bool:
        left, right = self.get(target), self.get(source)
        if left is None or right is None:
            return False
        if collection:
            right = self.get(right.element_type or "")
        return right is not None and right.family in left.accepts


def create_condition_types() -> ConditionTypes:
    registry = ConditionTypes()
    for key in TEXT_TYPES | {"enum"}:
        registry.register(
            key,
            ConditionType(
                "text", frozenset({"text", "number"}), ordered=True, text=True
            ),
        )
    for key in ("integer", "decimal", "currency", "duration"):
        registry.register(
            key, ConditionType("number", frozenset({"number"}), ordered=True)
        )
    for key in ("date", "datetime", "boolean"):
        registry.register(key, ConditionType(key, frozenset({key}), ordered=True))
    for key, element in (
        ("string_array", "short_text"),
        ("multi_url", "url"),
        ("multi_enum", "enum"),
        ("multi_email", "email"),
        ("multi_phone", "phone"),
    ):
        registry.register(
            key, ConditionType(key, frozenset({key}), element_type=element)
        )
    for key in ("relation", "relation_many"):
        registry.register(
            key,
            ConditionType(
                "reference",
                frozenset({"reference"}),
                element_type="relation" if key == "relation_many" else None,
            ),
        )
    return registry


condition_types = create_condition_types()
