"""Candidate fields for view mappings in a not-yet-published object source."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.presentation.entity_ui import selectable_view_field
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from mp_crm.options.models import Catalog


def view_field_options(
    source: object, *, option_catalogs: tuple[Catalog, ...] = ()
) -> dict[str, dict[str, list[str]]]:
    if not is_string_object(source):
        fail_definition("View field options require an object source")
    draft = dict(source)
    # An unfinished view mapping must not prevent the editor from offering choices.
    draft.pop("ui", None)
    definition = parse_definition(draft, option_catalogs=option_catalogs)
    fields = tuple(field for field in definition.fields if selectable_view_field(field))
    raw_ui = source.get("ui")
    ui = raw_ui if is_string_object(raw_ui) else {}
    raw_views = ui.get("recordViews")
    views = raw_views if is_string_object(raw_views) else {}
    raw_calendar = views.get("calendar")
    calendar = raw_calendar if is_string_object(raw_calendar) else {}
    start_key = calendar.get("startField")
    start = next((field for field in fields if field.key == start_key), None)
    temporal = start.type if start and start.type in {"date", "datetime"} else None

    def keys(*types: str) -> list[str]:
        return [field.key for field in fields if field.type in types]

    return {
        "kanban": {"statusField": keys("enum")},
        "calendar": {
            "startField": keys("date", "datetime"),
            "endField": [
                field.key
                for field in fields
                if temporal is not None
                and field.type == temporal
                and field.key != start_key
            ],
            "durationField": keys("duration") if temporal == "datetime" else [],
            "allDayField": keys("boolean") if temporal == "datetime" else [],
            "colorField": keys("enum"),
        },
    }
