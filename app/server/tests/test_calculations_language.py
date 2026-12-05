"""Deferred pure acceptance of the closed calculation language and exact numbers."""

from __future__ import annotations

from fractions import Fraction

import pytest

from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.interpreter import Budget, evaluate
from mp_crm.calculations.parser import parse
from mp_crm.calculations.type_checker import check


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        ("0.1 + 0.2", Fraction(3, 10)),
        ("round(-1.25, 1)", Fraction(-13, 10)),
        ("round(1.25, 1)", Fraction(13, 10)),
        ("1 / 0", None),
        ("1 % 0", None),
        ("false ?? true", False),
        ("0 ?? 42", Fraction(0)),
        ("null ?? 42", Fraction(42)),
        ('true ? 7 : length(left("x", -1))', Fraction(7)),
        ('coalesce(0, length(left("x", -1)))', Fraction(0)),
        ('false && (left("x", -1) == "x")', False),
        ('true || (left("x", -1) == "x")', True),
        ('concat(upper("a"), trim(" b "))', "Ab"),
        ('"A"."B" . lower("C")', "ABc"),
        ('let a = "a"; return a . "b";', "ab"),
        ('null . "optional"', None),
        ('right("abc", 0)', ""),
        ('left("abc", 2)', "ab"),
        ('length(["a", "b"])', Fraction(2)),
        ('["a", "b"]', ("a", "b")),
        ("null == null", True),
        (
            (
                "const base = 4 * 3; let total = base - 1; if (total < 0) { ret"
                "urn 0; } return total;"
            ),
            Fraction(11),
        ),
        (
            "let total = null; if (true) { total = 5; } else { total = 7; } total;",
            Fraction(5),
        ),
        ('if (true) { "not an implicit return"; } return 9;', Fraction(9)),
        (
            (
                "let total = 1; if (false) { total = 4; } "
                "else { total = 6; } return total;"
            ),
            Fraction(6),
        ),
    ],
)
def test_language_values(source: str, expected: object) -> None:
    def forbidden_reference(_: str) -> str:
        pytest.fail("A literal-only program must not load fields")

    program = check(parse(source), forbidden_reference)
    assert evaluate(program.program, {}, Budget()) == expected


@pytest.mark.parametrize(
    "source",
    [
        '__import__("os")',
        'eval("1")',
        "name.upper()",
        "while (true) { return 1; }",
        "quantity = 4;",
        "const a = 1; a = 2; a;",
        "[1, 2]",
        "true + 1",
        'left("abc", true)',
        "unknownFunction(1)",
        '1 + "x"',
        '1.25 . "x"',
        '["a"] . "b"',
        'return {"x": 1};',
        "new Date()",
        "1 ** 3",
    ],
)
def test_language_rejects_unsupported_execution(source: str) -> None:
    with pytest.raises(CalculationError):
        check(parse(source), lambda _: "short_text")


def test_dot_preserves_field_paths_on_both_sides() -> None:
    program = check(parse("owner.name . ' / ' . contact.label"), lambda _: "short_text")
    assert program.references == ("contact.label", "owner.name")
    assert (
        evaluate(
            program.program, {"owner.name": "Анна", "contact.label": "Борис"}, Budget()
        )
        == "Анна / Борис"
    )


def test_exact_field_arithmetic_and_dependencies() -> None:
    types = {"quantity": "integer", "price": "currency", "discount": "decimal"}
    source = "quantity * price - discount"
    checked = check(parse(source), types.__getitem__)
    assert checked.references == ("discount", "price", "quantity")
    result = evaluate(
        checked.program,
        {
            "quantity": 3,
            "price": Fraction(101, 100),
            "discount": Fraction(3, 100),
        },
        Budget(),
    )
    assert result == Fraction(3)


def test_duration_only_allows_typed_copy_condition_and_comparison() -> None:
    def resolve(_: str) -> str:
        return "duration"

    assert check(parse("elapsed ?? other"), resolve).result == "duration"
    assert check(parse("elapsed < other"), resolve).result == "boolean"
    for source in ("elapsed + other", "abs(elapsed)", "elapsed * 2", "elapsed < 2"):
        with pytest.raises(CalculationError):
            check(parse(source), resolve)


def test_source_token_depth_and_work_budgets_are_finite() -> None:
    sources = (
        "x" * 4097,
        "[" + ",".join('"x"' for _ in range(300)) + "]",
        " + ".join("1" for _ in range(40)),
    )
    for source in sources:
        with pytest.raises(CalculationLimitError):
            parse(source)
    checked = check(parse("1 + 2"), lambda _: "integer")
    with pytest.raises(CalculationLimitError):
        evaluate(checked.program, {}, Budget(remaining=1))


def test_incompatible_branch_mutations_are_rejected_before_runtime() -> None:
    with pytest.raises(CalculationError):
        check(
            parse('let v = null; if (true) { v = 2; } else { v = "x"; } v;'),
            lambda _: "integer",
        )


def test_long_dependency_list_is_rejected() -> None:
    with pytest.raises(CalculationLimitError):
        check(parse(" + ".join(f"f{i}" for i in range(17))), lambda _: "integer")


def test_bad_runtime_function_input_is_not_silently_coerced() -> None:
    checked = check(parse('left("x", -1)'), lambda _: "integer")
    with pytest.raises(CalculationError):
        evaluate(checked.program, {}, Budget())


def test_conditional_rejects_incompatible_branch_types() -> None:
    """Lazy evaluation does not permit an ill-typed conditional."""

    def no_reference(_path: str) -> str:
        pytest.fail("This expression has no field references")

    with pytest.raises(CalculationError, match="Incompatible expression types"):
        check(parse('true ? 7 : left("x", -1)'), no_reference)
