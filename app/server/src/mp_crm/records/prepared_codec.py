"""Closed, versioned wire format for prepared native metadata, never executable code.

The object pool preserves aliases without repeating complete definitions in every
path. Tags select only explicitly listed native value contracts; wire data cannot
import a class, call a compiler, or supply arbitrary constructor/type names.
"""

from __future__ import annotations

import json
from dataclasses import fields, is_dataclass
from datetime import date, datetime
from decimal import Decimal
from fractions import Fraction
from types import UnionType
from typing import (
    TYPE_CHECKING,
    Literal,
    TypeAliasType,
    Union,
    cast,
    get_args,
    get_origin,
    get_type_hints,
)
from uuid import UUID

from mp_crm.calculations.ast_nodes import Expression, LiteralValue, Program, Statement
from mp_crm.calculations.catalogue import (
    CalculationCatalogue,
    CalculationDependent,
    CalculationNode,
    PreparedCatalogue,
)
from mp_crm.calculations.excel import ExcelExpression, ExcelPart
from mp_crm.calculations.expression_template import ExpressionTag, ExpressionTemplate
from mp_crm.calculations.paths import CalculationPath, PathStep
from mp_crm.calculations.specs import CalculationSpec
from mp_crm.calculations.type_checker import CheckedProgram
from mp_crm.core.cache.key import CacheKey
from mp_crm.options.sources import OptionItem, OptionSourceSnapshot
from mp_crm.records.dynamic_values import DynamicOperand
from mp_crm.records.filters import (
    ComparisonFilter,
    ContainsFilter,
    DynamicFilter,
    EqFilter,
    FilterGroup,
    FilterNode,
    FilterOp,
    InFilter,
    IsNullFilter,
    RelationFilter,
)
from mp_crm.records.models import (
    AppliedPublicationStamp,
    FieldDefinition,
    IndexDefinition,
    ObjectDefinition,
    ScalarValue,
)
from mp_crm.records.schema_plan import identity_digest, source_digest
from mp_crm.relations.graph import PreparedRelations
from mp_crm.relations.models import (
    RecordReference,
    RelationDefinition,
    RelationKind,
    RelationSpec,
    RelationTargetEndpoint,
)

if TYPE_CHECKING:
    from collections.abc import Callable

# IDs are a wire contract; append new entries and bump the envelope version when
# native contracts change. There is no runtime module/class discovery.
_TYPES: tuple[type[object], ...] = (
    PreparedCatalogue,
    PreparedRelations,
    ObjectDefinition,
    FieldDefinition,
    IndexDefinition,
    RelationSpec,
    RelationDefinition,
    CalculationSpec,
    ExpressionTag,
    ExpressionTemplate,
    CalculationNode,
    CalculationDependent,
    CalculationPath,
    PathStep,
    CheckedProgram,
    Program,
    Statement,
    Expression,
    EqFilter,
    ComparisonFilter,
    ContainsFilter,
    InFilter,
    IsNullFilter,
    RelationFilter,
    DynamicFilter,
    FilterGroup,
    DynamicOperand,
    RecordReference,
    OptionItem,
    OptionSourceSnapshot,
    RelationTargetEndpoint,
    ExcelExpression,
    ExcelPart,
)
_NAMESPACE: dict[str, object] = {
    **{item.__name__: item for item in _TYPES},
    "UUID": UUID,
    "Literal": Literal,
    "Fraction": Fraction,
    "Decimal": Decimal,
    "date": date,
    "datetime": datetime,
    "ScalarValue": ScalarValue,
    "FilterNode": FilterNode,
    "FilterOp": FilterOp,
    "LiteralValue": LiteralValue,
    "RelationKind": RelationKind,
}
_HINTS: dict[int, dict[str, object]] = {}
_FORMAT = 10
_MAX_NODES = 2_000_000
_MAX_DEPTH = 128
_MAX_BYTES = 128 * 1024 * 1024
_PAIR = 2
_FRACTION_PARTS = 3


def prepared_key(stamp: AppliedPublicationStamp) -> CacheKey:
    return CacheKey(
        "metadata-prepared",
        "catalogue",
        f"{_FORMAT}:{stamp.generation}:{stamp.source_revision}:{stamp.identity_revision}",
    )


def _resolve_hint(hint: object) -> object:
    if isinstance(hint, TypeAliasType):
        if hint is ScalarValue:
            hint = (
                str
                | int
                | Decimal
                | bool
                | date
                | datetime
                | tuple[str, ...]
                | dict[str, object]
                | None
            )
        elif hint is LiteralValue:
            hint = str | Fraction | bool | None
        else:
            hint = hint.__value__
    return hint


def _matches(value: object, hint: object) -> bool:
    hint = _resolve_hint(hint)
    if hint is object:
        return True
    if hint is type(None):
        return value is None
    origin = get_origin(hint)
    args = get_args(hint)
    if origin in (UnionType, Union):
        return any(_matches(value, item) for item in args)
    if origin is Literal:
        return any(type(value) is type(item) and value == item for item in args)
    return _matches_container(value, hint, origin, args)


def _matches_container(
    value: object, hint: object, origin: object, args: tuple[object, ...]
) -> bool:
    if origin is tuple and isinstance(value, tuple):
        values = cast("tuple[object, ...]", value)
        if len(args) == _PAIR and args[1] is Ellipsis:
            return all(_matches(item, args[0]) for item in values)
        return len(values) == len(args) and all(
            _matches(item, arg) for item, arg in zip(values, args, strict=True)
        )
    if origin is dict and isinstance(value, dict):
        return all(
            _matches(k, args[0]) and _matches(v, args[1])
            for k, v in cast("dict[object, object]", value).items()
        )
    if origin is frozenset and isinstance(value, frozenset):
        return all(_matches(item, args[0]) for item in cast("frozenset[object]", value))
    return isinstance(hint, type) and type(value) is hint


def _construct(tag: int, attributes: dict[str, object]) -> object:
    if tag not in _HINTS:
        _HINTS[tag] = get_type_hints(
            _TYPES[tag], globalns=_NAMESPACE, localns=_NAMESPACE
        )
    if any(not _matches(attributes[name], hint) for name, hint in _HINTS[tag].items()):
        raise _invalid()
    constructor = cast("Callable[..., object]", _TYPES[tag])
    return constructor(**attributes)


def _invalid() -> ValueError:
    return ValueError("Invalid prepared metadata payload")


def _scalar(value: UUID | Fraction | Decimal | date) -> object:
    if isinstance(value, UUID):
        return ["uuid", str(value)]
    if isinstance(value, Fraction):
        return ["fraction", value.numerator, value.denominator]
    if isinstance(value, Decimal):
        return ["decimal", str(value)]
    if isinstance(value, datetime):
        return ["datetime", value.isoformat()]
    return ["date", value.isoformat()]


class _Encoder:
    def __init__(self) -> None:
        self.pool: list[object] = []
        self.references: dict[int, int] = {}

    def value(self, value: object) -> object:
        if value is None or type(value) in (str, int, bool, float):
            return value
        if isinstance(value, (UUID, Fraction, Decimal, date)):
            return _scalar(value)
        if isinstance(value, (tuple, list, set, frozenset, dict)):
            if isinstance(value, dict):
                mapping = cast("dict[object, object]", value)
                return [
                    "map",
                    [[self.value(k), self.value(v)] for k, v in mapping.items()],
                ]
            sequence = cast(
                "tuple[object, ...] | list[object] | set[object] | frozenset[object]",
                value,
            )
            tag = (
                "tuple"
                if isinstance(value, tuple)
                else "set"
                if isinstance(value, (set, frozenset))
                else "list"
            )
            return [tag, [self.value(item) for item in sequence]]
        if type(value) not in _TYPES or not is_dataclass(value):
            raise _invalid()
        identity = id(value)
        if identity not in self.references:
            index = len(self.pool)
            self.references[identity] = index
            self.pool.append(None)
            self.pool[index] = [
                _TYPES.index(type(value)),
                {
                    field.name: self.value(getattr(value, field.name))
                    for field in fields(value)
                },
            ]
        return ["ref", self.references[identity]]


class _Decoder:
    def __init__(self, pool: list[object]) -> None:
        self.pool = pool
        self.restored: dict[int, object] = {}
        self.visiting: set[int] = set()

    def value(self, raw: object, depth: int = 0) -> object:
        if depth > _MAX_DEPTH:
            raise _invalid()
        if raw is None or type(raw) in (str, int, bool, float):
            return raw
        if not isinstance(raw, list):
            raise _invalid()
        parts = cast("list[object]", raw)
        if len(parts) < _PAIR or not isinstance(parts[0], str):
            raise _invalid()
        tag, value = parts[:2]
        if tag == "fraction" and len(parts) == _FRACTION_PARTS:
            if type(value) is not int or type(parts[2]) is not int:
                raise _invalid()
            return Fraction(value, parts[2])
        if len(parts) != _PAIR:
            raise _invalid()
        return self.tagged(tag, value, depth)

    def tagged(self, tag: object, value: object, depth: int) -> object:
        if tag in ("uuid", "decimal", "date", "datetime") and isinstance(value, str):
            if tag == "uuid":
                return UUID(value)
            if tag == "decimal":
                return Decimal(value)
            return (
                date.fromisoformat(value)
                if tag == "date"
                else datetime.fromisoformat(value)
            )
        if tag == "ref":
            return self.reference(value, depth + 1)
        if tag in ("tuple", "list", "set", "map") and isinstance(value, list):
            values = cast("list[object]", value)
            if tag == "map":
                result: dict[object, object] = {}
                for pair in values:
                    if (
                        not isinstance(pair, list)
                        or len(cast("list[object]", pair)) != _PAIR
                    ):
                        raise _invalid()
                    pair = cast("list[object]", pair)
                    key = self.value(pair[0], depth + 1)
                    if key in result:
                        raise _invalid()
                    result[key] = self.value(pair[1], depth + 1)
                return result
            restored = [self.value(item, depth + 1) for item in values]
            return (
                tuple(restored)
                if tag == "tuple"
                else frozenset(restored)
                if tag == "set"
                else restored
            )
        raise _invalid()

    def reference(self, raw: object, depth: int) -> object:
        if type(raw) is not int:
            raise _invalid()
        index = raw
        if index in self.restored:
            return self.restored[index]
        if index < 0 or index >= len(self.pool) or index in self.visiting:
            raise _invalid()
        entry = self.pool[index]
        if not isinstance(entry, list) or len(cast("list[object]", entry)) != _PAIR:
            raise _invalid()
        entry = cast("list[object]", entry)
        tag, attributes = entry
        if type(tag) is not int or not isinstance(attributes, dict):
            raise _invalid()
        if tag < 0 or tag >= len(_TYPES):
            raise _invalid()
        attributes = cast("dict[str, object]", attributes)
        native_type = _TYPES[tag]
        if not is_dataclass(native_type):
            raise _invalid()
        if set(attributes) != {field.name for field in fields(native_type)}:
            raise _invalid()
        self.visiting.add(index)
        restored = {
            key: self.value(value, depth + 1) for key, value in attributes.items()
        }
        result = _construct(tag, restored)
        self.visiting.remove(index)
        self.restored[index] = result
        return result


def encode_prepared(
    stamp: AppliedPublicationStamp, catalogue: CalculationCatalogue
) -> bytes:
    if (
        source_digest(catalogue.definitions) != stamp.source_revision
        or identity_digest(catalogue.definitions) != stamp.identity_revision
    ):
        raise _invalid()
    encoder = _Encoder()
    root = encoder.value(catalogue.prepared())
    return json.dumps(
        {
            "format": _FORMAT,
            "revision": prepared_key(stamp).revision,
            "root": root,
            "pool": encoder.pool,
        },
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode()


def decode_prepared(
    stamp: AppliedPublicationStamp, payload: bytes
) -> CalculationCatalogue | None:
    try:
        if len(payload) > _MAX_BYTES:
            raise _invalid()
        raw = cast("object", json.loads(payload))
        if not isinstance(raw, dict) or set(cast("dict[str, object]", raw)) != {
            "format",
            "revision",
            "root",
            "pool",
        }:
            return None
        envelope = cast("dict[str, object]", raw)
        pool = envelope["pool"]
        if (
            type(envelope["format"]) is not int
            or envelope["format"] != _FORMAT
            or envelope["revision"] != prepared_key(stamp).revision
            or not isinstance(pool, list)
            or len(cast("list[object]", pool)) > _MAX_NODES
        ):
            return None
        state = _Decoder(cast("list[object]", pool)).value(envelope["root"])
        if not isinstance(state, PreparedCatalogue):
            return None
        if (
            source_digest(state.definitions) != stamp.source_revision
            or identity_digest(state.definitions) != stamp.identity_revision
        ):
            return None
        return CalculationCatalogue.from_prepared(state)
    except (
        ValueError,
        TypeError,
        KeyError,
        IndexError,
        RecursionError,
        ArithmeticError,
    ):
        return None
