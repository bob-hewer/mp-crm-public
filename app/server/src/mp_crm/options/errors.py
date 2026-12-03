"""Stable validation details for a newly assigned unavailable option."""

from mp_crm.records.errors import ValueValidationError


class OptionUnavailableError(ValueValidationError):
    def __init__(self, field: str, keys: list[str]) -> None:
        super().__init__("The selected field option is not available")
        self.details: dict[str, object] = {"field": field, "optionKeys": keys}
