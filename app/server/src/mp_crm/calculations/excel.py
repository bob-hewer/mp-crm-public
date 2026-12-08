"""Compile scalar record expressions for Formualizer's Excel engine."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from fractions import Fraction
from importlib.metadata import distribution
from math import isfinite
from typing import TYPE_CHECKING

from formualizer import CellRef, FormulaDialect, ParserError, Workbook, parse
from pydantic import BaseModel, Field

from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.numeric import rational
from mp_crm.calculations.type_checker import compatible, merge
from mp_crm.calculations.value_codec import template_text

if TYPE_CHECKING:
    from formualizer import ASTNode

SOURCE_PART = re.compile(r'"(?:[^"]|"")*"|\[@([A-Za-z0-9_-]{1,64})\]')
OPENING = re.compile(r"\{\{|\[@([A-Za-z0-9_-]{1,64})\]")
MAX_NODES = 256
EXCEL_DATE_EPOCH = date(1899, 12, 31)
EXCEL_1900_LEAP_DAY = 60
MAX_EXCEL_DATE = (date.max - EXCEL_DATE_EPOCH).days + 1
RESULT_TYPES = {
    "number": "decimal",
    "string": "short_text",
    "boolean": "boolean",
    "date": "date",
    "datetime": "datetime",
    "duration": "duration",
}


# Scalar functions with predictable output. Evaluation, rounding and coercions
# belong to Formualizer. Grid lookups, dynamic references and volatile functions
# have no record-expression contract.
class FunctionCatalogue(BaseModel):
    types: dict[str, str]
    binding_arities: dict[str, tuple[int, int]] = Field(alias="bindingArities")
    sql_bindings: frozenset[str] = Field(alias="sqlBindings")


def _function_catalogue() -> FunctionCatalogue:
    resource = distribution("mp-crm-server").locate_file(
        "mp_crm/_excel_calculations/excel-functions.json"
    )
    return FunctionCatalogue.model_validate_json(resource.read_text(encoding="utf-8"))


EXCEL_FUNCTIONS = _function_catalogue()


@dataclass(frozen=True, slots=True)
class ExcelPart:
    kind: str
    value: str
    tags: tuple[str, ...] = ()
    result: str = "string"


@dataclass(frozen=True, slots=True)
class ExcelExpression:
    parts: tuple[ExcelPart, ...]
    result: str


@dataclass(frozen=True, slots=True)
class _SourceToken:
    start: int
    end: int
    kind: str
    value: str


def _source_tokens(source: str) -> list[_SourceToken]:
    # The nearest closing delimiter depends on whether we start inside a string.
    # Each quote swaps the two states; an escaped double quote swaps them twice.
    ends: dict[int, int] = {}
    outside: int | None = None
    inside: int | None = None
    for i in reversed(range(len(source))):
        if source[i] == '"':
            outside, inside = inside, outside
        elif source.startswith("}}", i):
            outside = i + 2
        elif outside is not None and source.startswith("{{", i):
            ends[i] = outside
    tokens: list[_SourceToken] = []
    pos = 0
    while match := OPENING.search(source, pos):
        start, pos = match.span()
        if match[1]:
            tokens.append(_SourceToken(start, pos, "tag", match[1]))
        elif start in ends:
            pos = ends[start]
            tokens.append(
                _SourceToken(start, pos, "block", source[start + 2 : pos - 2])
            )
    return tokens


def expression_tag_ids(source: str) -> set[str]:
    tags: set[str] = set()
    for token in _source_tokens(source):
        if token.kind == "tag":
            tags.add(token.value)
        else:
            tags.update(
                match[1]
                for match in SOURCE_PART.finditer(token.value)
                if match[1] is not None
            )
    return tags


def _reference_type(node: ASTNode, inputs: tuple[str, ...]) -> str:
    ref = node.get_reference()
    if (
        isinstance(ref, CellRef)
        and ref.sheet is None
        and ref.col == 1
        and 1 <= ref.row <= len(inputs)
    ):
        return inputs[ref.row - 1]
    message = "Use inserted tags for field references"
    raise CalculationError(message)


def _literal_type(value: object) -> str:
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, str):
        return "string"
    return "null" if value is None else "number"


def _operator_type(operator: str | None, args: tuple[str, ...]) -> str:
    if operator in {"=", "<>", "<", ">", "<=", ">="}:
        merge(args[0], args[1])
        return "boolean"
    if operator == "&":
        return "string"
    if operator in {"+", "-", "*", "/", "^", "%"} and all(
        compatible(arg, "number") for arg in args
    ):
        return "number"
    message = "Arithmetic requires numeric operands"
    raise CalculationError(message)


def _function_type(name: str, args: tuple[str, ...]) -> str:
    conditional_arity, fallback_arity = 3, 2
    signature = EXCEL_FUNCTIONS.types.get(name)
    if (
        signature == "branch"
        and len(args) == conditional_arity
        and compatible(args[0], "boolean")
    ):
        return merge(args[1], args[2])
    if signature == "fallback" and len(args) == fallback_arity:
        return merge(args[0], args[1])
    if signature and signature not in {"branch", "fallback"}:
        return signature
    message = f"Unsupported scalar function or arguments: {name}"
    raise CalculationError(message)


def _node_type(node: ASTNode, inputs: tuple[str, ...], budget: list[int]) -> str:
    budget[0] -= 1
    if budget[0] < 0:
        message = "Expression contains too many operations"
        raise CalculationError(message)
    node_type = node.node_type()
    if node_type == "Reference":
        return _reference_type(node, inputs)
    if node_type == "Literal":
        value: object = node.get_literal_value()
        return _literal_type(value)
    args = tuple(_node_type(child, inputs, budget) for child in node.children())
    if node_type in {"BinaryOp", "UnaryOp"}:
        return _operator_type(node.get_operator(), args)
    if node_type == "Function":
        return _function_type(node.get_function_name() or "", args)
    message = "Only scalar formulas are supported"
    raise CalculationError(message)


def _formula(source: str, types: dict[str, str]) -> ExcelPart:
    source = source.strip().removeprefix("=")
    tags: list[str] = []

    def substitute(match: re.Match[str]) -> str:
        tag = match[1]
        if tag is None:
            return match[0]
        if tag not in tags:
            tags.append(tag)
        return f"A{tags.index(tag) + 1}"

    # Reserve generated cells. Before binding tags, reject any raw grid address
    # (including a raw A1 alongside an actual chip).
    try:
        unbound = SOURCE_PART.sub(lambda m: "0" if m[1] else m[0], source)
        original = parse("=" + unbound.strip(), dialect=FormulaDialect.OpenFormula)
        if tuple(original.walk_refs()):
            message = "Use inserted tags for field references"
            raise CalculationError(message)
        ast = parse(
            "=" + SOURCE_PART.sub(substitute, source).strip(),
            dialect=FormulaDialect.OpenFormula,
        )
    except (ValueError, ParserError) as error:
        message = "Invalid Excel formula"
        raise CalculationError(message) from error
    if any(tag not in types for tag in tags):
        message = "Expression contains an unknown tag"
        raise CalculationError(message)
    result = _node_type(ast, tuple(types[tag] for tag in tags), [MAX_NODES])
    return ExcelPart("formula", ast.to_formula(), tuple(tags), result)


def compile_excel(source: str, types: dict[str, str]) -> ExcelExpression:
    items = _source_tokens(source)
    if items and items[0].kind == "block":
        first = items[0]
        if (
            source[: first.start].strip() in {"", "="}
            and not source[first.end :].strip()
        ):
            part = _formula(first.value, types)
            return ExcelExpression((part,), RESULT_TYPES.get(part.result, "short_text"))
    text = any(
        item.kind == "tag" and types.get(item.value) == "string" for item in items
    )
    if not text:
        part = _formula(source, types)
        return ExcelExpression((part,), RESULT_TYPES.get(part.result, "short_text"))
    parts: list[ExcelPart] = []
    end = 0
    for item in items:
        if item.start > end:
            parts.append(ExcelPart("text", source[end : item.start]))
        if item.kind == "tag":
            parts.append(ExcelPart("tag", item.value))
        else:
            parts.append(_formula(item.value, types))
        end = item.end
    if end < len(source):
        parts.append(ExcelPart("text", source[end:]))
    return ExcelExpression(tuple(parts), "short_text")


def _run(part: ExcelPart, values: dict[str, object]) -> object:
    book = Workbook()
    sheet = book.sheet("Expression")
    for row, tag in enumerate(part.tags, start=1):
        value = values[tag]
        if isinstance(value, datetime):
            value = value.astimezone(UTC).replace(tzinfo=None)
        elif isinstance(value, (Decimal, Fraction)):
            try:
                value = float(value)
            except OverflowError as error:
                message = "Numeric input exceeds the Excel range"
                raise CalculationError(message) from error
            if not isfinite(value):
                message = "Numeric input exceeds the Excel range"
                raise CalculationError(message)
        sheet.set_value(row, 1, value)
    sheet.set_formula(1, 2, part.value)
    result: object = book.evaluate_cell("Expression", 1, 2)
    if isinstance(result, float) and isfinite(result):
        return Decimal(str(result))
    if isinstance(result, datetime):
        return result.replace(tzinfo=UTC)
    if result is None or isinstance(result, (str, bool, int, date)):
        return result
    message = "Excel formula evaluation failed"
    raise CalculationError(message)


def _evaluate_part(part: ExcelPart, values: dict[str, object]) -> object:
    # A standalone chip is an identity, including CRM null.
    if len(part.tags) == 1 and part.value == "=A1":
        return values[part.tags[0]]
    result = _run(part, values)
    if part.result == "date":
        if isinstance(result, datetime):
            return result.date()
        if isinstance(result, (Decimal, int)) and not isinstance(result, bool):
            return _serial_date(result)
    return result


def _serial_date(value: Decimal | int) -> date:
    # Date-returning functions may expose a number in the workbook's 1900 system.
    # Excel's fictitious 1900-02-29 has no corresponding CRM date.
    if (
        not 0 <= value <= MAX_EXCEL_DATE
        or value != int(value)
        or value == EXCEL_1900_LEAP_DAY
    ):
        message = "Excel formula returned an invalid date"
        raise CalculationError(message)
    return EXCEL_DATE_EPOCH + timedelta(days=int(value) - (value > EXCEL_1900_LEAP_DAY))


def _block_text(part: ExcelPart, values: dict[str, object]) -> str:
    value = _evaluate_part(part, values)
    return template_text(rational(value) if isinstance(value, Decimal) else value)


def evaluate_excel(
    expression: ExcelExpression, values: dict[str, object], text_values: dict[str, str]
) -> object:
    if len(expression.parts) == 1 and expression.parts[0].kind == "formula":
        return _evaluate_part(expression.parts[0], values)
    return "".join(
        text_values[part.value]
        if part.kind == "tag"
        else _block_text(part, values)
        if part.kind == "formula"
        else part.value
        for part in expression.parts
    )


def excel_binding_call(name: str, values: tuple[object, ...]) -> object:
    """Map one scalar workflow function to the same workbook evaluation path."""
    identifiers = tuple(str(index) for index in range(len(values)))
    cells = ", ".join(f"A{index}" for index in range(1, len(values) + 1))
    return _run(
        ExcelPart("formula", f"={name}({cells})", identifiers),
        dict(zip(identifiers, values, strict=True)),
    )
