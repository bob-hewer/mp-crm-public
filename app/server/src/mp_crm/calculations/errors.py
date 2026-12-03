"""Calculation failures are safe application validation errors."""

from mp_crm.records.errors import ValueValidationError


class CalculationError(ValueValidationError):
    """An expression or its bounded execution cannot produce a valid result."""

    configuration_field: tuple[str, str, str] | None = None


class CalculationLimitError(CalculationError):
    """The operation exceeds a declared deterministic resource limit."""
