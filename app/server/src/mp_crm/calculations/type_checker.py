"""Static types and reference collection for the closed expression language."""

from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
from typing import TYPE_CHECKING

from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.functions import FUNCTIONS

if TYPE_CHECKING:
    from collections.abc import Callable

    from mp_crm.calculations.ast_nodes import Expression, Program, Statement


MAX_TYPE_CHECK_WORK = 1024
MAX_DEPENDENCIES = 16
ROUND_ARITIES = frozenset({1, 2})
NUMERIC_FUNCTIONS = frozenset({"min", "max", "abs", "round", "floor", "ceil"})
BOOLEAN_FUNCTIONS = frozenset({"contains", "startsWith", "endsWith"})
TWO_ARGUMENT_FUNCTIONS = BOOLEAN_FUNCTIONS | {"left", "right"}


type TypeResolver = Callable[[str], str]


@dataclass(frozen=True, slots=True)
class CheckedProgram:
    program: Program
    result: str
    references: tuple[str, ...]
    clock_dependent: bool = False


def compatible(left: str, right: str) -> bool:
    return left == right or "null" in (left, right)


def merge(left: str, right: str) -> str:
    if not compatible(left, right):
        error_message = "Incompatible expression types"
        raise CalculationError(error_message)
    return right if left == "null" else left


def kind(field_type: str) -> str:
    if field_type in {"integer", "decimal", "currency"}:
        return "number"
    if field_type in {
        "short_text",
        "long_text",
        "enum",
        "url",
        "email",
        "phone",
        "uuid",
        "auto_number",
    }:
        return "string"
    if field_type in {
        "string_array",
        "multi_enum",
        "multi_url",
        "multi_email",
        "multi_phone",
    }:
        return "array"
    if field_type in {"boolean", "date", "datetime", "duration"}:
        return field_type
    error_message = "Unsupported expression field type"
    raise CalculationError(error_message)


class TypeChecker:
    def __init__(self, resolve: TypeResolver) -> None:
        self.resolve = resolve
        self.references: set[str] = set()
        self.work = 0
        self.clock_dependent = False

    def expression(self, node: Expression, locals_: dict[str, tuple[str, bool]]) -> str:
        self.work += 1
        if self.work > MAX_TYPE_CHECK_WORK:
            message = "Expression AST exceeds type-check budget"
            raise CalculationLimitError(message)
        if node.kind == "literal":
            return self._literal_type(node)
        if node.kind == "reference":
            return self._reference_type(node, locals_)
        if node.kind == "call" and node.value == "elapsedSeconds":
            self.clock_dependent = True
        args = tuple(self.expression(child, locals_) for child in node.children)
        return self._composite_type(node, args)

    @staticmethod
    def _literal_type(node: Expression) -> str:
        if node.value is None:
            return "null"
        if isinstance(node.value, bool):
            return "boolean"
        return "number" if isinstance(node.value, Fraction) else "string"

    def _reference_type(
        self, node: Expression, locals_: dict[str, tuple[str, bool]]
    ) -> str:
        name = str(node.value)
        if name in locals_:
            return locals_[name][0]
        self.references.add(name)
        if len(self.references) > MAX_DEPENDENCIES:
            message = "Formula exceeds 16 dependencies"
            raise CalculationLimitError(message)
        return kind(self.resolve(name))

    def _composite_type(self, node: Expression, args: tuple[str, ...]) -> str:
        if node.kind == "array":
            if any(value != "string" for value in args):
                message = "Only arrays of strings are supported"
                raise CalculationError(message)
            return "array"
        if node.kind == "unary":
            expected = "boolean" if node.value == "!" else "number"
            if not compatible(args[0], expected):
                message = "Invalid unary operand type"
                raise CalculationError(message)
            return expected
        if node.kind == "conditional":
            if args[0] != "boolean":
                message = "A conditional requires a boolean condition"
                raise CalculationError(message)
            return merge(args[1], args[2])
        if node.kind == "binary":
            return self.binary(str(node.value), args)
        return self.function(str(node.value), args)

    @staticmethod
    def binary(operator: str, args: tuple[str, ...]) -> str:
        left, right = args
        if operator == ".":
            return TypeChecker.function("concat", args)
        if operator == "??":
            return merge(left, right)
        if operator in {"&&", "||"}:
            if left != "boolean" or right != "boolean":
                error_message = "Logical operators require booleans"
                raise CalculationError(error_message)
            return "boolean"
        if operator in {"==", "!=", "<", ">", "<=", ">="}:
            if not compatible(left, right):
                error_message = "Comparison requires compatible operand types"
                raise CalculationError(error_message)
            if operator not in {"==", "!="} and "array" in (left, right):
                error_message = "Arrays only support equality"
                raise CalculationError(error_message)
            return "boolean"
        result = merge(left, right)
        if result == "string" and operator == "+":
            return result
        if result not in {"number", "null"}:
            error_message = "Arithmetic requires numbers, not duration/date/text"
            raise CalculationError(error_message)
        return "number"

    @staticmethod
    def function(name: str, args: tuple[str, ...]) -> str:
        if name not in FUNCTIONS or not args:
            message = "Unknown function or empty function argument list"
            raise CalculationError(message)
        if name == "coalesce":
            result = "null"
            for value in args:
                result = merge(result, value)
            return result
        TypeChecker._check_arity(name, args)
        literal_types = {
            "dateValue": ("string", "date"),
            "datetimeValue": ("string", "datetime"),
            "durationValue": ("number", "duration"),
            "elapsedSeconds": ("datetime", "duration"),
        }
        if name in literal_types:
            expected, result_type = literal_types[name]
            if args[0] != expected:
                message = "Incorrect typed literal argument"
                raise CalculationError(message)
            return result_type
        if name == "length":
            if args[0] not in {"string", "array", "null"}:
                message = "length requires a string or array"
                raise CalculationError(message)
            return "number"
        expected = "number" if name in NUMERIC_FUNCTIONS else "string"
        for index, value in enumerate(args):
            current = "number" if name in {"left", "right"} and index == 1 else expected
            if not compatible(value, current):
                message = "Incorrect function argument type"
                raise CalculationError(message)
        return "boolean" if name in BOOLEAN_FUNCTIONS else expected

    @staticmethod
    def _check_arity(name: str, args: tuple[str, ...]) -> None:
        if name in {"min", "max", "concat"}:
            return
        if name == "round":
            if len(args) not in ROUND_ARITIES:
                message = "round accepts one or two arguments"
                raise CalculationError(message)
            return
        count = 2 if name in TWO_ARGUMENT_FUNCTIONS else 1
        if len(args) != count:
            message = "Wrong function arity"
            raise CalculationError(message)

    @staticmethod
    def _declare(
        statement: Statement, value: str, environment: dict[str, tuple[str, bool]]
    ) -> None:
        if statement.name in environment or statement.name in FUNCTIONS:
            message = "Duplicate or reserved local variable"
            raise CalculationError(message)
        environment[statement.name] = (value, statement.kind == "let")

    @staticmethod
    def _assign(
        statement: Statement, value: str, environment: dict[str, tuple[str, bool]]
    ) -> None:
        if statement.name not in environment or not environment[statement.name][1]:
            message = "Only mutable local variables may be assigned"
            raise CalculationError(message)
        old, mutable = environment[statement.name]
        environment[statement.name] = (merge(old, value), mutable)

    def _branch(
        self, statement: Statement, value: str, environment: dict[str, tuple[str, bool]]
    ) -> tuple[str, bool]:
        if value != "boolean":
            message = "if requires a boolean condition"
            raise CalculationError(message)
        yes_environment, no_environment = environment.copy(), environment.copy()
        yes, _, yes_returns = self.block(statement.body, yes_environment)
        no, _, no_returns = self.block(statement.otherwise, no_environment)
        # Branch declarations remain local; merge changes to existing variables.
        for name, (_, mutable) in tuple(environment.items()):
            environment[name] = (
                merge(yes_environment[name][0], no_environment[name][0]),
                mutable,
            )
        return merge(yes, no), yes_returns and no_returns

    def block(
        self,
        statements: tuple[Statement, ...],
        environment: dict[str, tuple[str, bool]],
    ) -> tuple[str, str, bool]:
        # Explicit returns and the last top-level expression are distinct.
        # Expression statements inside if blocks do not implicitly return.
        last = "null"
        returns = "null"
        always = False
        for statement in statements:
            if statement.expression is None:
                error_message = "Incomplete statement"
                raise CalculationError(error_message)
            value = self.expression(statement.expression, environment)
            if statement.kind in {"let", "const"}:
                self._declare(statement, value, environment)
                last = "null"
            elif statement.kind == "assign":
                self._assign(statement, value, environment)
                last = "null"
            elif statement.kind == "if":
                branch_returns, branch_always = self._branch(
                    statement, value, environment
                )
                returns = merge(returns, branch_returns)
                always = always or branch_always
                last = "null"
            elif statement.kind == "return":
                returns = merge(returns, value)
                always = True
            else:
                last = value
        return returns, last, always


def check(program: Program, resolve: TypeResolver) -> CheckedProgram:
    checker = TypeChecker(resolve)
    returned, last, always = checker.block(program.statements, {})
    result = merge(returned, "null" if always else last)
    return CheckedProgram(
        program, result, tuple(sorted(checker.references)), checker.clock_dependent
    )
