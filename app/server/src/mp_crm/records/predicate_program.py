"""Portable predicate programs for SQL, snapshots and browser drafts.

The browser evaluator is compiled from PROGRAMS by scripts/export_predicates.py.
Each primitive uses SQL three-valued logic: comparisons with NULL are unknown,
membership in an empty set is false, and negating unknown preserves it.
"""

from collections.abc import Callable, Iterable
from typing import Literal

type Primitive = Literal[
    "equal", "less", "greater", "member", "contains", "prefix", "suffix", "null"
]
type Instruction = tuple[Primitive] | tuple[Primitive, Literal["not"]]
type Atom = Literal[
    "always",
    "unknown",
    "yes",
    "no",
    "left_null",
    "right_null",
    "empty",
    "has_null",
    "member",
    "equal",
    "less",
    "greater",
    "contains",
    "prefix",
    "suffix",
]
type Branch = tuple[Atom, Atom]

# A fold returns its decisive input if present, otherwise unknown if one
# input is unavailable, otherwise the identity (also the empty-group result).
GROUPS = {"and": False, "or": True}


def group_value(logic: str, inputs: Iterable[bool | None]) -> bool | None:
    decisive = GROUPS[logic]
    unknown = False
    for value in inputs:
        if value is decisive:
            return decisive
        unknown |= value is None
    return None if unknown else not decisive


PROGRAMS: dict[str, Instruction] = {
    "eq": ("equal",),
    "ne": ("equal", "not"),
    "lt": ("less",),
    "lte": ("greater", "not"),
    "gt": ("greater",),
    "gte": ("less", "not"),
    "in": ("member",),
    "not_in": ("member", "not"),
    "contains": ("contains",),
    "not_contains": ("contains", "not"),
    "starts_with": ("prefix",),
    "not_starts_with": ("prefix", "not"),
    "ends_with": ("suffix",),
    "not_ends_with": ("suffix", "not"),
    "is_null": ("null",),
    "is_not_null": ("null", "not"),
    "has": ("member",),
    "not_has": ("member", "not"),
    "has_task_resource": ("member",),
    "not_has_task_resource": ("member", "not"),
    "has_blocking": ("member",),
}

_KNOWN: tuple[Branch, ...] = (("left_null", "unknown"), ("right_null", "unknown"))
MEMBERSHIP: tuple[Branch, ...] = (
    ("right_null", "unknown"),
    ("empty", "no"),
    ("left_null", "unknown"),
    ("member", "yes"),
    ("has_null", "unknown"),
    ("always", "no"),
)
VALUE_PROGRAMS: dict[Primitive, tuple[Branch, ...]] = {
    "null": (("always", "left_null"),),
    "member": (("always", "member"),),
    "equal": (*_KNOWN, ("always", "equal")),
    "less": (*_KNOWN, ("always", "less")),
    "greater": (*_KNOWN, ("always", "greater")),
    "contains": (*_KNOWN, ("always", "contains")),
    "prefix": (*_KNOWN, ("always", "prefix")),
    "suffix": (*_KNOWN, ("always", "suffix")),
}


def value_program(
    branches: tuple[Branch, ...], read: Callable[[Atom], bool | None]
) -> bool | None:
    for guard, result in branches:
        if guard == "always" or read(guard):
            if result == "unknown":
                return None
            if result in {"yes", "no"}:
                return result == "yes"
            return read(result)
    message = "Predicate primitive needs an unconditional result"
    raise AssertionError(message)


def run_predicate[T](
    operator: str, primitive: Callable[[Primitive], T], negate: Callable[[T], T]
) -> T:
    program = PROGRAMS[operator]
    result = primitive(program[0])
    return negate(result) if program[-1] == "not" else result


def relation_predicate[T](
    operator: str, matched: T, absent: Callable[[], T], negate: Callable[[T], T]
) -> T:
    """Relations compare sets of *visible* references, including the empty set."""
    return run_predicate(
        operator,
        lambda instruction: absent() if instruction == "null" else matched,
        negate,
    )
