"""Regression checks for bounded round arguments and exact numeric output."""

from fractions import Fraction

import pytest

from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.functions import invoke


@pytest.mark.parametrize(
    "arguments",
    [(), (Fraction(1), Fraction(2), Fraction(3))],
    ids=["missing-value", "too-many-values"],
)
def test_round_rejects_invalid_argument_count(arguments: tuple[object, ...]) -> None:
    with pytest.raises(CalculationError):
        invoke("round", arguments)


def test_round_preserves_exact_half_away_from_zero() -> None:
    assert invoke("round", (Fraction(25, 10),)) == Fraction(3)
    assert invoke("round", (Fraction(-25, 10),)) == Fraction(-3)
    assert invoke("round", (Fraction(125, 100), Fraction(1))) == Fraction(13, 10)
