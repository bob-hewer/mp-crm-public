"""Pratt expressions and bounded statement blocks; no eval/exec/SQL translation."""

from fractions import Fraction
from functools import lru_cache

from mp_crm.calculations.ast_nodes import Expression, Program, Statement
from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.lexer import Token, tokenize
from mp_crm.calculations.numeric import bounded

_PRECEDENCE = {
    "??": 1,
    "||": 2,
    "&&": 3,
    "==": 4,
    "!=": 4,
    "<": 5,
    ">": 5,
    "<=": 5,
    ">=": 5,
    ".": 6,
    "+": 6,
    "-": 6,
    "*": 7,
    "/": 7,
    "%": 7,
}
MAX_DEPTH = 32
_RESERVED = frozenset({"let", "const", "if", "else", "return", "true", "false", "null"})


class Parser:
    def __init__(self, source: str) -> None:
        self.tokens = tokenize(source)
        self.position = 0
        self.depth = 0

    @property
    def current(self) -> Token:
        return self.tokens[self.position]

    def take(self) -> Token:
        value = self.current
        if value.kind != "end":
            self.position += 1
        return value

    def accept(self, text: str) -> bool:
        if self.current.text == text and self.current.kind != "string":
            self.take()
            return True
        return False

    def expect(self, text: str) -> None:
        if not self.accept(text):
            error_message = "Unexpected token or missing expression delimiter"
            raise CalculationError(error_message)

    def name(self) -> str:
        token = self.take()
        if token.kind != "name" or token.text in _RESERVED:
            error_message = "Expected a local identifier"
            raise CalculationError(error_message)
        return token.text

    def block(self, *, braces: bool = False) -> tuple[Statement, ...]:
        self.depth += 1
        if self.depth > MAX_DEPTH:
            error_message = "Expression/block depth exceeds 32"
            raise CalculationLimitError(error_message)
        if braces:
            self.expect("{")
        statements: list[Statement] = []
        while self.current.kind != "end" and not (braces and self.current.text == "}"):
            if self.accept(";"):
                continue
            statements.append(self.statement())
        if braces:
            self.expect("}")
        self.depth -= 1
        return tuple(statements)

    def statement(self) -> Statement:
        if self.current.text in {"let", "const"} and self.current.kind == "name":
            kind = self.take().text
            name = self.name()
            self.expect("=")
            result = Statement(kind, name, self.expression())
        elif self.accept("return"):
            result = Statement("return", expression=self.expression())
        elif self.accept("if"):
            self.expect("(")
            condition = self.expression()
            self.expect(")")
            yes = self.block(braces=True)
            no: tuple[Statement, ...] = ()
            if self.accept("else"):
                no = (
                    (self.statement(),)
                    if self.current.text == "if"
                    else self.block(braces=True)
                )
            return Statement("if", expression=condition, body=yes, otherwise=no)
        elif self.current.kind == "name" and self.tokens[self.position + 1].text == "=":
            name = self.name()
            self.expect("=")
            result = Statement("assign", name, self.expression())
        else:
            result = Statement("expression", expression=self.expression())
        if (
            not self.accept(";")
            and self.current.kind != "end"
            and self.current.text != "}"
        ):
            error_message = "Statements must be separated by semicolons"
            raise CalculationError(error_message)
        return result

    def expression(self, minimum: int = 0) -> Expression:
        self.depth += 1
        if self.depth > MAX_DEPTH:
            error_message = "Expression/block depth exceeds 32"
            raise CalculationLimitError(error_message)
        left = self.prefix()
        while self.current.text in _PRECEDENCE and self.current.kind == "symbol":
            operator = self.current.text
            precedence = _PRECEDENCE[operator]
            if precedence < minimum:
                break
            self.take()
            right = self.expression(precedence + 1)
            left = Expression("binary", operator, (left, right))
        if minimum == 0 and self.accept("?"):
            yes = self.expression()
            self.expect(":")
            left = Expression("conditional", children=(left, yes, self.expression()))
        self.depth -= 1
        return left

    def prefix(self) -> Expression:
        token = self.take()
        if token.kind == "number":
            return Expression("literal", bounded(Fraction(token.text)))
        if token.kind == "string":
            return Expression("literal", token.text)
        if token.text in {"!", "+", "-"}:
            return Expression("unary", token.text, (self.expression(8),))
        if token.text == "(":
            expression = self.expression()
            self.expect(")")
            return expression
        if token.text == "[":
            return Expression("array", children=self.arguments("]"))
        return self._named_prefix(token)

    def _named_prefix(self, token: Token) -> Expression:
        if token.kind != "name":
            error_message = "Expected an expression"
            raise CalculationError(error_message)
        if token.text in {"true", "false", "null"}:
            return Expression(
                "literal", {"true": True, "false": False, "null": None}[token.text]
            )
        if token.text in _RESERVED or token.text.startswith("__"):
            error_message = "Reserved expression name"
            raise CalculationError(error_message)
        name = token.text
        if self.accept("("):
            return Expression("call", name, self.arguments(")"))
        while self.current.kind == "symbol" and self.current.text == ".":
            previous = self.tokens[self.position - 1]
            next_token = self.tokens[self.position + 1]
            if (
                previous.offset + len(previous.text) != self.current.offset
                or next_token.offset != self.current.offset + 1
                or next_token.kind != "name"
            ):
                break
            self.take()
            name += "." + self.name()
        return Expression("reference", name)

    def arguments(self, end: str) -> tuple[Expression, ...]:
        values: list[Expression] = []
        if self.accept(end):
            return ()
        while True:
            values.append(self.expression())
            if self.accept(end):
                return tuple(values)
            self.expect(",")


@lru_cache(maxsize=256)
def parse(source: str) -> Program:
    parser = Parser(source)
    program = Program(parser.block())
    if parser.current.kind != "end" or not program.statements:
        error_message = "Unexpected trailing syntax or empty program"
        raise CalculationError(error_message)
    _check_tree_depth(program)
    return program


def _check_tree_depth(program: Program) -> None:
    pending: list[tuple[Expression | Statement, int]] = [
        (item, 1) for item in program.statements
    ]
    while pending:
        node, depth = pending.pop()
        if depth > MAX_DEPTH:
            error_message = "Expression AST depth exceeds 32"
            raise CalculationLimitError(error_message)
        if isinstance(node, Expression):
            pending.extend((item, depth + 1) for item in node.children)
        else:
            if node.expression is not None:
                pending.append((node.expression, depth + 1))
            pending.extend((item, depth + 1) for item in (*node.body, *node.otherwise))
