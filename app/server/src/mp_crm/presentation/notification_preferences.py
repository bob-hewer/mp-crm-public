"""Delivery choices stored in private UI preferences."""

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.errors import fail_value

CATEGORIES = frozenset({"system", "responsible", "creator", "favorites", "reminders"})


def validate_notifications(raw: object) -> None:
    if not is_string_object(raw) or set(raw) != {"badge", "categories"}:
        fail_value("Invalid notification settings")
    if type(raw["badge"]) is not bool:
        fail_value("Invalid notification badge setting")
    categories = raw["categories"]
    if not is_string_object(categories) or frozenset(categories) != CATEGORIES:
        fail_value("Invalid notification categories")
    for channels in categories.values():
        if (
            not is_string_object(channels)
            or set(channels) != {"popup", "push"}
            or not all(type(value) is bool for value in channels.values())
        ):
            fail_value("Invalid notification channels")
