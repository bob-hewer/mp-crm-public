"""A table coloring override need not repeat the always-enabled table flag."""

import pytest

from mp_crm.presentation.entity_ui import parse_ui
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordError
from tests.presentation_support import document


def test_table_coloring_without_enabled_and_clear() -> None:
    fields = parse_definition(document()).fields
    ui = parse_ui(
        {"recordViews": {"table": {"coloring": {"mode": "field", "field": "status"}}}},
        fields,
    )
    assert ui.table_coloring is not None
    assert ui.table_coloring.field == "status"
    assert parse_ui({"recordViews": {"table": {}}}, fields).table_coloring is None


@pytest.mark.parametrize("enabled", [False, None, 0, 1, "true"])
def test_table_cannot_be_disabled_or_use_nonboolean_enabled(enabled: object) -> None:
    with pytest.raises(RecordError, match="Table is always enabled"):
        parse_ui(
            {"recordViews": {"table": {"enabled": enabled}}},
            parse_definition(document()).fields,
        )
