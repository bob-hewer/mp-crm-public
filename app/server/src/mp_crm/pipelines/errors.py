"""Structured missing-input response shared by every record mutation channel."""

from mp_crm.records.errors import ValueValidationError


class PipelineRequirementsError(ValueValidationError):
    def __init__(self, details: dict[str, object]) -> None:
        super().__init__("Заполните обязательные поля и условия перехода")
        self.details = details
