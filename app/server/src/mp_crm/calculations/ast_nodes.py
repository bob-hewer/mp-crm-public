"""Immutable syntax nodes for the closed calculation language."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from fractions import Fraction


type LiteralValue = str | Fraction | bool | None


@dataclass(frozen=True, slots=True)
class Expression:
    kind: str
    value: LiteralValue = None
    children: tuple[Expression, ...] = ()


@dataclass(frozen=True, slots=True)
class Statement:
    kind: str
    name: str = ""
    expression: Expression | None = None
    body: tuple[Statement, ...] = ()
    otherwise: tuple[Statement, ...] = ()


@dataclass(frozen=True, slots=True)
class Program:
    statements: tuple[Statement, ...]
