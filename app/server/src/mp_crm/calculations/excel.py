"""Compile scalar record expressions for Formualizer's Excel engine."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from fractions import Fraction
from importlib.metadata import distribution
from typing import TYPE_CHECKING

from formualizer import CellRef, FormulaDialect, ParserError, Workbook, parse
from pydantic import BaseModel, Field

from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.type_checker import compatible, merge
from mp_crm.calculations.value_codec import template_text

if TYPE_CHECKING:
    from formualizer import ASTNode

TAG = re.compile(r"\[@([A-Za-z0-9_-]{1,64})\]")
SOURCE_PART = re.compile(r'"(?:[^"]|"")*"|\[@([A-Za-z0-9_-]{1,64})\]')
BLOCK_OR_TAG = re.compile(
    r'\{\{((?:"(?:[^"]|"")*"|\}(?!\})|[^"\}])*)\}\}|\[@([A-Za-z0-9_-]{1,64})\]'
)
MAX_NODES = 256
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


@dataclass(frozen=True, slots=True)
class ExcelExpression:
    parts: tuple[ExcelPart, ...]
    result: str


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


def _formula(source: str, types: dict[str, str]) -> tuple[ExcelPart, str]:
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
    return ExcelPart("formula", ast.to_formula(), tuple(tags)), result


def compile_excel(source: str, types: dict[str, str]) -> ExcelExpression:
    body = source.strip().removeprefix("=")
    items = tuple(BLOCK_OR_TAG.finditer(body))
    text = any(
        match[2] is not None and types.get(match[2]) == "string" for match in items
    )
    if not text:
        part, result = _formula(body, types)
        return ExcelExpression((part,), RESULT_TYPES.get(result, "short_text"))
    parts: list[ExcelPart] = []
    end = 0
    for match in BLOCK_OR_TAG.finditer(source):
        if match.start() > end:
            parts.append(ExcelPart("text", source[end : match.start()]))
        if match[2] is not None:
            parts.append(ExcelPart("tag", match[2]))
        else:
            part, _ = _formula(match[1], types)
            parts.append(part)
        end = match.end()
    if end < len(source):
        parts.append(ExcelPart("text", source[end:]))
    return ExcelExpression(tuple(parts), "short_text")


def _run(part: ExcelPart, values: dict[str, object]) -> object:
    book = Workbook()
    sheet = book.sheet("Expression")
    for row, tag in enumerate(part.tags, start=1):
        value = values[tag]
        sheet.set_value(
            row, 1, float(value) if isinstance(value, (Decimal, Fraction)) else value
        )
    sheet.set_formula(1, 2, part.value)
    result = book.evaluate_cell("Expression", 1, 2)
    if isinstance(result, float):
        return Decimal(str(result))
    if result is None or isinstance(result, (str, bool, int, date)):
        return result
    message = "Excel formula did not return a scalar value"
    raise CalculationError(message)


def evaluate_excel(
    expression: ExcelExpression, values: dict[str, object], text_values: dict[str, str]
) -> object:
    if len(expression.parts) == 1 and expression.parts[0].kind == "formula":
        part = expression.parts[0]
        # A standalone chip is an identity, including CRM null.
        if len(part.tags) == 1 and part.value == "=A1":
            return values[part.tags[0]]
        result = _run(part, values)
        if expression.result == "date" and isinstance(result, datetime):
            return result.date()
        return result
    return "".join(
        text_values[part.value]
        if part.kind == "tag"
        else template_text(_run(part, values))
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
