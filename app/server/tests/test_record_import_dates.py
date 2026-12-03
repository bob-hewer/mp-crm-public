"""DST transitions require explicit offsets when a spreadsheet time is ambiguous."""

import pytest

from mp_crm.core.access.import_values import source_datetime
from mp_crm.records.errors import ValueValidationError


@pytest.mark.parametrize("wall", ["2026-03-29T02:30:00", "25.10.2026 02:30:00"])
def test_import_rejects_missing_or_ambiguous_wall_time(wall: str) -> None:
    with pytest.raises(ValueValidationError, match="смещением UTC"):
        source_datetime(wall, "Europe/Berlin")


def test_import_accepts_explicit_offsets_during_dst_overlap() -> None:
    first = source_datetime("2026-10-25T02:30:00+02:00", "Europe/Berlin")
    second = source_datetime("2026-10-25T02:30:00+01:00", "Europe/Berlin")
    assert first.isoformat() == "2026-10-25T00:30:00+00:00"
    assert second.isoformat() == "2026-10-25T01:30:00+00:00"
