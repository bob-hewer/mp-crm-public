"""Bounded lexical analysis. Tokens never become Python code."""

from dataclasses import dataclass

from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.core.contracts.value_shapes import is_text

MAX_SOURCE = 4096
MAX_TOKENS = 512
CONTROL_CHARACTER_END = 32
UNICODE_ESCAPE_DIGITS = 4
SURROGATE_START = 0xD800
SURROGATE_END = 0xDFFF
_DOUBLE = frozenset({"==", "!=", "<=", ">=", "&&", "||", "??"})
_SINGLE = frozenset("+-*/%<>()[]{}?:;,=.!")
_ESCAPES = {
    "n": "\n",
    "r": "\r",
    "t": "\t",
    "b": "\b",
    "f": "\f",
    "\\": "\\",
    '"': '"',
    "'": "'",
    "/": "/",
}


@dataclass(frozen=True, slots=True)
class Token:
    kind: str
    text: str
    offset: int


def _string(source: str, start: int) -> tuple[str, int]:
    quote = source[start]
    index = start + 1
    value: list[str] = []
    while index < len(source):
        char = source[index]
        index += 1
        if char == quote:
            return "".join(value), index
        if ord(char) < CONTROL_CHARACTER_END:
            error_message = "Unescaped control character in string"
            raise CalculationError(error_message)
        if char == "\\":
            if index >= len(source):
                break
            escape = source[index]
            index += 1
            if escape == "u":
                digits = source[index : index + 4]
                if len(digits) != UNICODE_ESCAPE_DIGITS or any(
                    x not in "0123456789abcdefABCDEF" for x in digits
                ):
                    error_message = "Invalid Unicode escape"
                    raise CalculationError(error_message)
                point = int(digits, 16)
                if SURROGATE_START <= point <= SURROGATE_END:
                    error_message = "Surrogate escapes are not supported"
                    raise CalculationError(error_message)
                char = chr(point)
                index += 4
            elif escape in _ESCAPES:
                char = _ESCAPES[escape]
            else:
                error_message = "Unsupported string escape"
                raise CalculationError(error_message)
        value.append(char)
    error_message = "Unterminated string literal"
    raise CalculationError(error_message)


def _name_token(source: str, start: int) -> tuple[Token, int]:
    index = start + 1
    while (
        index < len(source)
        and source[index].isascii()
        and (source[index].isalnum() or source[index] == "_")
    ):
        index += 1
    return Token("name", source[start:index], start), index


def _number_token(source: str, start: int) -> tuple[Token, int]:
    index = start + 1
    while index < len(source) and source[index] in "0123456789":
        index += 1
    if source[index : index + 1] == "." and source[index + 1 : index + 2].isdigit():
        index += 1
        while index < len(source) and source[index] in "0123456789":
            index += 1
    return Token("number", source[start:index], start), index


def _next_token(source: str, start: int) -> tuple[Token, int]:
    char = source[start]
    if char in {"'", '"'}:
        value, index = _string(source, start)
        return Token("string", value, start), index
    if char.isascii() and (char.isalpha() or char == "_"):
        return _name_token(source, start)
    if char in "0123456789":
        return _number_token(source, start)
    if source[start : start + 2] in _DOUBLE:
        return Token("symbol", source[start : start + 2], start), start + 2
    if char in _SINGLE:
        return Token("symbol", char, start), start + 1
    message = "Unsupported expression token"
    raise CalculationError(message)


def tokenize(source: str) -> tuple[Token, ...]:
    if not is_text(source) or not source.strip() or len(source) > MAX_SOURCE:
        message = "Expression must contain 1 to 4096 characters"
        raise CalculationLimitError(message)
    result: list[Token] = []
    index = 0
    while index < len(source):
        if source[index].isspace():
            index += 1
            continue
        token, index = _next_token(source, index)
        result.append(token)
        if len(result) > MAX_TOKENS:
            message = "Expression exceeds 512 tokens"
            raise CalculationLimitError(message)
    return (*result, Token("end", "", len(source)))
