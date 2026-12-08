"""Deterministic bounded interpretation of validated syntax; all I/O is elsewhere."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from fractions import Fraction
from typing import TYPE_CHECKING

from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.functions import invoke, text
from mp_crm.calculations.numeric import bounded, rational

if TYPE_CHECKING:
    from collections.abc import Mapping

    from mp_crm.calculations.ast_nodes import Expression, Program, Statement


@dataclass(slots=True)
class Budget:
    remaining: int = 20_000

    def spend(self, amount: int = 1) -> None:
        self.remaining -= amount
        if self.remaining < 0:
            error_message = "Calculation work budget exhausted"
            raise CalculationLimitError(error_message)


@dataclass(slots=True)
class Local:
    value: object
    mutable: bool


class Interpreter:
    def __init__(
        self,
        references: Mapping[str, object],
        budget: Budget,
        *,
        strict_arithmetic: bool = False,
        reject_zero_division: bool = False,
        evaluation_time: datetime | None = None,
    ) -> None:
        self.references = references
        self.budget = budget
        self.strict_arithmetic = strict_arithmetic
        self.reject_zero_division = reject_zero_division
        self.evaluation_time = evaluation_time

    def expression(self, node: Expression, locals_: dict[str, Local]) -> object:
        self.budget.spend()
        handlers = {
            "literal": self._literal,
            "reference": self._reference,
            "array": self._array,
            "conditional": self._conditional,
            "call": self._call,
            "unary": self._unary,
            "binary": self._binary,
        }
        handler = handlers.get(node.kind)
        if handler is None:
            message = "Unsupported expression node"
            raise CalculationError(message)
        return handler(node, locals_)

    @staticmethod
    def _literal(node: Expression, _locals: dict[str, Local]) -> object:
        return node.value

    def _reference(self, node: Expression, locals_: dict[str, Local]) -> object:
        name = str(node.value)
        return locals_[name].value if name in locals_ else self.references[name]

    def _array(self, node: Expression, locals_: dict[str, Local]) -> object:
        return tuple(text(self.expression(child, locals_)) for child in node.children)

    def _conditional(self, node: Expression, locals_: dict[str, Local]) -> object:
        condition = self.expression(node.children[0], locals_)
        branch = 1 if condition is True else 2
        return self.expression(node.children[branch], locals_)

    def _call(self, node: Expression, locals_: dict[str, Local]) -> object:
        if node.value == "coalesce":
            for child in node.children:
                value = self.expression(child, locals_)
                if value is not None:
                    return value
            return None
        values = tuple(self.expression(child, locals_) for child in node.children)
        if self.strict_arithmetic and node.value == "concat":
            values = tuple("" if value is None else value for value in values)
        return invoke(str(node.value), values, evaluation_time=self.evaluation_time)

    def _unary(self, node: Expression, locals_: dict[str, Local]) -> object:
        value = self.expression(node.children[0], locals_)
        if value is None:
            return Fraction(0) if self.strict_arithmetic and node.value != "!" else None
        if node.value == "!":
            return not value
        return rational(value) if node.value == "+" else -rational(value)

    def _binary(self, node: Expression, locals_: dict[str, Local]) -> object:
        left = self.expression(node.children[0], locals_)
        operator = str(node.value)
        if operator == "??" and left is not None:
            return left
        if operator == "&&" and left is not True:
            return False
        if operator == "||" and left is True:
            return True
        right = self.expression(node.children[1], locals_)
        if (
            self.reject_zero_division
            and operator in {"/", "%"}
            and (right is None or right == 0)
        ):
            message = "Division by zero"
            raise CalculationError(message)
        return binary(operator, left, right, strict_arithmetic=self.strict_arithmetic)

    def block(
        self,
        statements: tuple[Statement, ...],
        environment: dict[str, Local],
    ) -> tuple[bool, object]:
        result: object = None
        for statement in statements:
            self.budget.spend()
            if statement.expression is None:
                error_message = "Incomplete statement"
                raise CalculationError(error_message)
            value = self.expression(statement.expression, environment)
            if statement.kind in {"let", "const"}:
                environment[statement.name] = Local(value, statement.kind == "let")
                result = None
            elif statement.kind == "assign":
                local = environment.get(statement.name)
                if local is None or not local.mutable:
                    error_message = "Assignment to an immutable/unknown local"
                    raise CalculationError(error_message)
                local.value = value
                result = None
            elif statement.kind == "return":
                return True, value
            elif statement.kind == "if":
                body = statement.body if value is True else statement.otherwise
                returned, result = self.block(body, environment.copy())
                if returned:
                    return True, result
                result = None
            else:
                result = value
        return False, result


def _numeric_binary(
    operator: str, left: object, right: object, *, strict_arithmetic: bool
) -> object:
    first, second = rational(left), rational(right)
    if operator == "+":
        return bounded(first + second)
    if operator == "-":
        return bounded(first - second)
    if operator == "*":
        return bounded(first * second)
    if not second:
        if strict_arithmetic:
            message = "Division by zero"
            raise CalculationError(message)
        return None
    if operator == "/":
        return bounded(first / second)
    if operator == "%":
        return bounded(first - int(first / second) * second)
    message = "Unsupported expression operation"
    raise CalculationError(message)


def binary(
    operator: str, left: object, right: object, *, strict_arithmetic: bool = False
) -> object:
    if operator == "??":
        return right if left is None else left
    if operator in {"&&", "||"}:
        return right is True
    if operator in {"==", "!="}:
        same = left == right
        return same if operator == "==" else not same
    if left is None or right is None:
        if not strict_arithmetic:
            return None
        if operator == "." or (
            operator == "+" and (isinstance(left, str) or isinstance(right, str))
        ):
            left = "" if left is None else left
            right = "" if right is None else right
        elif operator in {"+", "-", "*", "/", "%"}:
            left = 0 if left is None else left
            right = 0 if right is None else right
        else:
            return None
    return _ordered_binary(operator, left, right, strict_arithmetic=strict_arithmetic)


def _ordered_binary(
    operator: str, left: object, right: object, *, strict_arithmetic: bool
) -> object:
    if operator in {"<", ">", "<=", ">="}:
        order = scalar_order(left, right)
        return {"<": order < 0, ">": order > 0, "<=": order <= 0, ">=": order >= 0}[
            operator
        ]
    if operator == ".":
        return text(text(left) + text(right))
    if operator == "+" and isinstance(left, str) and isinstance(right, str):
        return text(left + right)
    return _numeric_binary(operator, left, right, strict_arithmetic=strict_arithmetic)


def evaluate(
    program: Program,
    references: Mapping[str, object],
    budget: Budget,
    *,
    strict_arithmetic: bool = False,
    evaluation_time: datetime | None = None,
) -> object:
    interpreter = Interpreter(
        references,
        budget,
        strict_arithmetic=strict_arithmetic,
        evaluation_time=evaluation_time,
    )
    return interpreter.block(program.statements, {})[1]


def scalar_order(left: object, right: object) -> int:
    if isinstance(left, (int, Decimal, Fraction)) and not isinstance(left, bool):
        a, b = rational(left), rational(right)
        return (a > b) - (a < b)
    if isinstance(left, str) and isinstance(right, str):
        return (left > right) - (left < right)
    if isinstance(left, datetime) and isinstance(right, datetime):
        return (left > right) - (left < right)
    if isinstance(left, date) and isinstance(right, date):
        if isinstance(left, datetime) or isinstance(right, datetime):
            error_message = "Date and datetime cannot be compared"
            raise CalculationError(error_message)
        return (left > right) - (left < right)
    if isinstance(left, bool) and isinstance(right, bool):
        return (left > right) - (left < right)
    error_message = "Comparison requires homogeneous scalar operands"
    raise CalculationError(error_message)
