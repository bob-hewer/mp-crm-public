"""Typed workflow adapter for the existing bounded calculation language."""

from __future__ import annotations

from dataclasses import replace
from decimal import Decimal
from fractions import Fraction
from functools import lru_cache
from typing import TYPE_CHECKING

from mp_crm.calculations.ast_nodes import Expression
from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.excel import EXCEL_FUNCTIONS, excel_binding_call
from mp_crm.calculations.expression_source import parse_expression_source
from mp_crm.calculations.interpreter import Budget, Interpreter, Local
from mp_crm.calculations.numeric import rational
from mp_crm.calculations.parser import parse
from mp_crm.calculations.type_checker import MAX_DEPENDENCIES, TypeChecker, kind
from mp_crm.core.workflows.expression_conversions import (
    CONVERSIONS,
    conversion_type,
    convert,
)
from mp_crm.core.workflows.value_types import ValueType, compatible
from mp_crm.fields.catalogue import ARRAY_TYPES, GENERATED_TYPES

if TYPE_CHECKING:
    from collections.abc import Mapping

    from pydantic import JsonValue

    from mp_crm.calculations.expression_source import ExpressionSource

ROOTS = frozenset(
    {"input", "steps", "trigger", "item", "index", "parent", "currentRecord"}
)
MAX_TEMPLATE = 16_000
MAX_TEMPLATE_EXPRESSIONS = 32
NUMERIC = frozenset({"integer", "decimal", "currency", "number"})
IDENTITIES = frozenset({"record_id", "relation", "records"})


def symbolic(value: JsonValue) -> bool:
    if isinstance(value, dict):
        return set(value) in ({"$ref"}, {"$expr"}, {"$template"}) or any(
            symbolic(item) for item in value.values()
        )
    return isinstance(value, list) and any(symbolic(item) for item in value)


def mapping_kind(value: JsonValue) -> str | None:
    if isinstance(value, dict) and len(value) == 1:
        return next(
            (key for key in ("$ref", "$expr", "$template") if key in value), None
        )
    return None


def mapping_source(value: JsonValue) -> ExpressionSource:
    key = mapping_kind(value)
    if key is None or not isinstance(value, dict):
        message = "Workflow mapping requires a string source"
        raise CalculationError(message)
    source = value[key]
    if key == "$ref" and not isinstance(source, str):
        message = "Workflow mapping requires a string source"
        raise CalculationError(message)
    return parse_expression_source(source)


def validate_path(path: str) -> str:
    parts = path.split(".")
    if (
        not path
        or parts[0] not in ROOTS
        or any(not part or part.startswith("__") for part in parts)
    ):
        message = "Unsupported workflow reference"
        raise CalculationError(message)
    return path


def _adapt(node: Expression) -> Expression:
    children = tuple(_adapt(child) for child in node.children)
    if node.kind == "call" and node.value == "ref":
        if (
            len(children) != 1
            or children[0].kind != "literal"
            or not isinstance(children[0].value, str)
        ):
            message = "ref requires one literal reference path"
            raise CalculationError(message)
        return Expression("reference", validate_path(children[0].value))
    if (
        node.kind == "call"
        and node.value == "IF"
        and len(children) == EXCEL_FUNCTIONS.binding_arities["IF"][0]
    ):
        return Expression("conditional", children=children)
    if node.kind == "call" and node.value == "ABS":
        return replace(node, value="abs", children=children)
    if node.kind == "reference":
        validate_path(str(node.value))
    if node.kind == "call" and node.value == "elapsedSeconds":
        message = "Workflow expressions must not depend on the current clock"
        raise CalculationError(message)
    return replace(node, children=children)


@lru_cache(maxsize=256)
def expression(source: str) -> Expression:
    program = parse(source)
    if len(program.statements) != 1 or program.statements[0].kind != "expression":
        message = "Workflow values accept one expression, not statements"
        raise CalculationError(message)
    node = program.statements[0].expression
    if node is None:
        message = "Missing workflow expression"
        raise CalculationError(message)
    return _adapt(node)


@lru_cache(maxsize=256)
def template(source: str) -> tuple[str | Expression, ...]:
    if len(source) > MAX_TEMPLATE:
        message = "Workflow template exceeds the size limit"
        raise CalculationLimitError(message)
    result: list[str | Expression] = []
    start = 0
    count = 0
    while (opening := source.find("{{", start)) >= 0:
        result.append(source[start:opening])
        closing = _template_end(source, opening + 2)
        result.append(expression(source[opening + 2 : closing].strip()))
        count += 1
        if count > MAX_TEMPLATE_EXPRESSIONS:
            message = "Workflow template has too many expressions"
            raise CalculationLimitError(message)
        start = closing + 2
    result.append(source[start:])
    return tuple(result)


def _template_end(source: str, start: int) -> int:
    quote = ""
    escaped = False
    for index in range(start, len(source) - 1):
        char = source[index]
        if escaped:
            escaped = False
        elif quote and char == "\\":
            escaped = True
        elif quote and char == quote:
            quote = ""
        elif not quote and char in {"'", '"'}:
            quote = char
        elif not quote and source[index : index + 2] == "}}":
            return index
    message = "Unclosed workflow template expression"
    raise CalculationError(message)


def dependencies(node: Expression) -> tuple[str, ...]:
    paths: set[str] = set()

    def visit(current: Expression) -> None:
        if current.kind == "reference":
            paths.add(str(current.value))
        for child in current.children:
            visit(child)

    visit(node)
    if len(paths) > MAX_DEPENDENCIES:
        message = "Workflow expression exceeds 16 dependencies"
        raise CalculationLimitError(message)
    return tuple(sorted(paths))


def mapping_references(value: JsonValue) -> tuple[str, ...]:
    tag = mapping_kind(value)
    if tag is None:
        return ()
    source = mapping_source(value)
    if tag == "$ref":
        return (validate_path(source.source),)
    if tag == "$expr":
        return dependencies(expression(source.program_source))
    return tuple(
        sorted(
            {
                path
                for chunk in template(source.source)
                if isinstance(chunk, Expression)
                for path in dependencies(chunk)
            }
        )
    )


def _scalar(value: ValueType) -> str:
    if value.kind == "null":
        return "null"
    if value.kind == "number":
        return "number"
    if value.kind in IDENTITIES or value.many or value.kind == "json":
        message = "This operation requires scalar values"
        raise CalculationError(message)
    return kind(value.kind)


def _result(value: str) -> ValueType:
    return ValueType(
        {"string": "short_text", "array": "string_array"}.get(value, value)
    )


def merge(left: ValueType, right: ValueType) -> ValueType:
    if left.kind == "null" and (not left.many or right.many):
        return right
    if right.kind == "null" and (not right.many or left.many):
        return left
    if (
        left.kind in NUMERIC
        and right.kind in NUMERIC
        and not left.many
        and not right.many
    ):
        return left if left.kind == right.kind else ValueType("number")
    if compatible(left, right) and compatible(right, left):
        return left
    message = "Incompatible expression branches"
    raise CalculationError(message)


def infer(node: Expression, sources: Mapping[str, ValueType]) -> ValueType:
    if node.kind == "literal":
        if node.value is None:
            return ValueType("null")
        if isinstance(node.value, bool):
            return ValueType("boolean")
        return ValueType("number" if isinstance(node.value, Fraction) else "short_text")
    if node.kind == "reference":
        path = str(node.value)
        source = reference_type(path, sources)
        if source is None:
            message = f"Unknown typed workflow reference: {path}"
            raise CalculationError(message)
        return source
    args = tuple(infer(child, sources) for child in node.children)
    return _composite(node, args)


def reference_type(path: str, sources: Mapping[str, ValueType]) -> ValueType | None:
    if path in sources:
        return sources[path]
    parent = path
    while "." in parent:
        parent = parent.rsplit(".", 1)[0]
        source = sources.get(parent)
        # Record field catalogues stay closed: a hidden/missing field is not JSON.
        if source and source.kind == "json" and f"{parent}.id" not in sources:
            return ValueType("json")
    return None


def _array_type(args: tuple[ValueType, ...]) -> ValueType:
    result = ValueType("null")
    for value in args:
        if value.many:
            message = "Nested workflow arrays are unsupported"
            raise CalculationError(message)
        result = merge(result, value)
    if result.kind in GENERATED_TYPES | {"short_text", "long_text"}:
        return ValueType("string_array")
    if result.kind in {"email", "phone", "url"}:
        return ValueType("multi_" + result.kind)
    return replace(result, many=True)


def _composite(node: Expression, args: tuple[ValueType, ...]) -> ValueType:
    if node.kind == "array":
        return _array_type(args)
    if node.kind == "conditional":
        if args[0].kind != "boolean" or args[0].many:
            message = "A conditional requires a boolean condition"
            raise CalculationError(message)
        return merge(args[1], args[2])
    if node.kind == "binary":
        return _binary_type(str(node.value), args)
    if node.kind == "call":
        return _call_type(str(node.value), args)
    expected = "boolean" if node.value == "!" else "number"
    if _scalar(args[0]) not in {expected, "null"}:
        message = "Invalid unary operand type"
        raise CalculationError(message)
    return _result(expected)


def _binary_type(operator: str, args: tuple[ValueType, ...]) -> ValueType:
    if operator == "??":
        return merge(args[0], args[1])
    if operator in {"==", "!="}:
        merge(args[0], args[1])
        return ValueType("boolean")
    return _result(
        TypeChecker.binary(operator, tuple(_scalar(value) for value in args))
    )


def _excel_call_type(name: str, args: tuple[ValueType, ...]) -> ValueType:
    minimum, maximum = EXCEL_FUNCTIONS.binding_arities[name]
    if not minimum <= len(args) <= maximum:
        message = f"Invalid argument count for {name}"
        raise CalculationError(message)
    types = tuple(_scalar(value) for value in args)
    if name in {"SUM", "ROUND", "PMT"} and set(types) - {"number", "null"}:
        message = f"{name} requires numeric arguments"
        raise CalculationError(message)
    if name == "LEN" and set(types) - {"string", "null"}:
        message = "LEN requires text"
        raise CalculationError(message)
    result = EXCEL_FUNCTIONS.types[name]
    if result in {"branch", "fallback"}:
        message = f"Invalid arguments for {name}"
        raise CalculationError(message)
    return _result(result)


def _call_type(name: str, args: tuple[ValueType, ...]) -> ValueType:
    if name in EXCEL_FUNCTIONS.binding_arities:
        return _excel_call_type(name, args)
    if name in CONVERSIONS:
        return conversion_type(name, args)
    if name == "coalesce":
        if not args:
            message = "coalesce requires arguments"
            raise CalculationError(message)
        result = ValueType("null")
        for value in args:
            result = merge(result, value)
        return result
    if (
        name == "length"
        and len(args) == 1
        and (args[0].many or args[0].kind == "records")
    ):
        return ValueType("integer")
    return _result(TypeChecker.function(name, tuple(_scalar(value) for value in args)))


def mapping_type(value: JsonValue, sources: Mapping[str, ValueType]) -> ValueType:
    tag = mapping_kind(value)
    source = mapping_source(value)
    if tag == "$ref":
        return infer(Expression("reference", source.source), sources)
    if tag == "$expr":
        node = expression(source.program_source)
        dependencies(node)
        return infer(node, sources)
    for chunk in template(source.source):
        if isinstance(chunk, Expression):
            result = infer(chunk, sources)
            if (
                result.many
                or result.polymorphic
                or result.kind in ARRAY_TYPES | {"records"}
            ):
                message = "Template expressions require scalar values"
                raise CalculationError(message)
    return ValueType("short_text")


def expression_compatible(source: ValueType, target: ValueType) -> bool:
    return (
        (
            source.kind == "null"
            and (not source.many or target.many or target.kind in ARRAY_TYPES)
        )
        or (
            source.kind == "number"
            and target.kind in NUMERIC
            and not source.many
            and not target.many
        )
        or compatible(source, target)
    )


def literal_type(value: JsonValue) -> ValueType:
    if isinstance(value, list):
        return _array_type(tuple(literal_type(item) for item in value))
    if value is None:
        return ValueType("null")
    if isinstance(value, bool):
        return ValueType("boolean")
    if isinstance(value, int):
        return ValueType("integer")
    return ValueType("short_text" if isinstance(value, str) else "json")


class WorkflowInterpreter(Interpreter):
    def _array(self, node: Expression, locals_: dict[str, Local]) -> object:
        return tuple(self.expression(child, locals_) for child in node.children)

    def _call(self, node: Expression, locals_: dict[str, Local]) -> object:
        name = str(node.value)
        if name in CONVERSIONS:
            if len(node.children) != 1:
                message = f"{name} requires exactly one argument"
                raise CalculationError(message)
            return convert(name, self.expression(node.children[0], locals_))
        if name in EXCEL_FUNCTIONS.binding_arities:
            values = tuple(self.expression(child, locals_) for child in node.children)
            result = excel_binding_call(name, values)
            return rational(result) if isinstance(result, Decimal) else result
        return super()._call(node, locals_)


def evaluate(
    node: Expression,
    references: Mapping[str, object],
    budget: Budget,
    *,
    strict_arithmetic: bool = False,
    reject_zero_division: bool = False,
) -> object:
    return WorkflowInterpreter(
        references,
        budget,
        strict_arithmetic=strict_arithmetic,
        reject_zero_division=reject_zero_division,
    ).expression(node, {})
