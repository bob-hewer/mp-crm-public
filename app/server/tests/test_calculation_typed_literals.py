from datetime import UTC, date, datetime
from fractions import Fraction

import pytest

from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.interpreter import Budget, evaluate
from mp_crm.calculations.parser import parse
from mp_crm.calculations.type_checker import check


@pytest.mark.parametrize(
    ("source", "field_type", "value"),
    [
        ('value == dateValue("2026-09-20")', "date", date(2026, 9, 20)),
        (
            'value == datetimeValue("2026-09-20T12:00:00+03:00")',
            "datetime",
            datetime(2026, 9, 20, 9, tzinfo=UTC),
        ),
        ("value >= durationValue(3600)", "duration", Fraction(3601)),
        ('value == ["paid", "review"]', "multi_enum", ("paid", "review")),
    ],
)
def test_typed_filter_literals(source: str, field_type: str, value: object) -> None:
    checked = check(parse(source), lambda _: field_type)
    assert checked.result == "boolean"
    assert checked.references == ("value",)
    assert evaluate(checked.program, {"value": value}, Budget()) is True


@pytest.mark.parametrize(
    "source",
    [
        'dateValue("2026-02-30")',
        'datetimeValue("2026-09-20T12:00:00")',
        "durationValue(-1)",
        "durationValue(1.5)",
        "durationValue(315576001)",
        'durationValue("60")',
        "dateValue(123)",
        'dateValue("2026-09-20", "extra")',
        'dateValue("2026-09-20") == "2026-09-20"',
    ],
)
def test_invalid_typed_literals_fail_closed(source: str) -> None:
    with pytest.raises(CalculationError):
        evaluate(check(parse(source), lambda _: "date").program, {}, Budget())
