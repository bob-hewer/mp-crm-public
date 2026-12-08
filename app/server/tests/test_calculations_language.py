"""Deferred pure acceptance of the closed calculation language and exact numbers."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from fractions import Fraction
from pathlib import Path
from typing import NotRequired, TypedDict, cast

import pytest

from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.expression_source import parse_expression_source
from mp_crm.calculations.interpreter import Budget, evaluate
from mp_crm.calculations.numeric import bounded
from mp_crm.calculations.parser import parse
from mp_crm.calculations.type_checker import check
from mp_crm.core.workflows.expressions import evaluate as evaluate_workflow
from mp_crm.core.workflows.expressions import expression


class ExpressionCase(TypedDict):
    name: str
    source: str
    expected: list[str] | None
    workflowConversion: NotRequired[bool]


class ProgramCase(TypedDict):
    name: str
    source: str
    references: list[str]


class LimitCase(TypedDict):
    name: str
    left: str
    body: str
    right: str
    accept: int
    reject: int
    rejectSuffix: NotRequired[str]


class NumericBits(TypedDict):
    accepted: int
    rejected: int


class FormulaCases(TypedDict):
    expressions: list[ExpressionCase]
    programs: list[ProgramCase]
    limits: list[LimitCase]
    numericBits: NumericBits


FORMULA_CASES = cast(
    "FormulaCases",
    json.loads(
        (
            Path(__file__).parents[2] / "client/tests/fixtures/formula-cases.json"
        ).read_text(encoding="utf-8")
    ),
)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("12", ("12", 1, False)),
        ({"source": "{{ 12 }}", "version": 2}, ("{{ 12 }}", 2, True)),
    ],
)
def test_versioned_expression_source_preserves_authored_text(
    raw: object, expected: tuple[str, int, bool]
) -> None:
    source = parse_expression_source(raw)
    assert (source.source, source.version, source.strict_arithmetic) == expected


@pytest.mark.parametrize(
    "raw",
    [
        None,
        {"source": ""},
        {"source": "1", "version": 1},
        {"source": "1", "version": 2.0},
    ],
)
def test_versioned_expression_source_rejects_ambiguous_envelopes(raw: object) -> None:
    with pytest.raises(CalculationError, match="version 2"):
        parse_expression_source(raw)


def test_elapsed_seconds_preserves_duration_contract_with_a_fixed_read_time() -> None:
    now = datetime(2026, 12, 7, 12, 30, tzinfo=UTC)
    program = check(parse("elapsedSeconds(enteredAt)"), lambda _: "datetime")
    assert program.clock_dependent
    assert program.references == ("enteredAt",)
    for strict in (False, True):
        for entered, expected in (
            (now - timedelta(seconds=2, milliseconds=900), 2),
            (now + timedelta(seconds=1), 0),
            (None, None),
        ):
            assert (
                evaluate(
                    program.program,
                    {"enteredAt": entered},
                    Budget(),
                    strict_arithmetic=strict,
                    evaluation_time=now,
                )
                == expected
            )


def forbidden_reference(_: str) -> str:
    pytest.fail("A literal-only program must not load fields")


@pytest.mark.parametrize(
    "case",
    FORMULA_CASES["expressions"],
    ids=[case["name"] for case in FORMULA_CASES["expressions"]],
)
def test_shared_formula_expression(case: ExpressionCase) -> None:
    source = case["source"]
    if case.get("workflowConversion"):
        actual = evaluate_workflow(expression(source), {}, Budget())
    else:
        program = check(parse(source), forbidden_reference)
        actual = evaluate(program.program, {}, Budget())
    expected = case["expected"]
    if expected is None:
        assert actual is None
    else:
        assert isinstance(actual, Fraction)
        assert [str(actual.numerator), str(actual.denominator)] == expected


@pytest.mark.parametrize(
    "case",
    FORMULA_CASES["programs"],
    ids=[case["name"] for case in FORMULA_CASES["programs"]],
)
def test_shared_formula_program_references(case: ProgramCase) -> None:
    program = check(parse(case["source"]), lambda _: "short_text")
    assert list(program.references) == case["references"]


@pytest.mark.parametrize(
    "case",
    FORMULA_CASES["limits"],
    ids=[case["name"] for case in FORMULA_CASES["limits"]],
)
def test_shared_formula_limits(case: LimitCase) -> None:
    def source(count: int) -> str:
        return case["left"] * count + case["body"] + case["right"] * count

    assert parse(source(case["accept"])).statements
    with pytest.raises(CalculationLimitError):
        parse(source(case["reject"]) + case.get("rejectSuffix", ""))


def test_shared_formula_numeric_bit_limit() -> None:
    bits = FORMULA_CASES["numericBits"]
    allowed = 1 << (bits["accepted"] - 1)
    oversized = 1 << (bits["rejected"] - 1)
    assert bounded(Fraction(allowed)).numerator == allowed
    assert bounded(Fraction(1, allowed)).denominator == allowed
    with pytest.raises(CalculationLimitError):
        bounded(Fraction(oversized))
    with pytest.raises(CalculationLimitError):
        bounded(Fraction(1, oversized))


@pytest.mark.parametrize(
    ("source", "expected"),
    [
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
