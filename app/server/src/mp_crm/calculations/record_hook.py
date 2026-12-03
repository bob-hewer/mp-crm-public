"""Small application hook, independent of the persistence implementation."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.calculations.errors import CalculationError

if TYPE_CHECKING:
    from mp_crm.calculations.i_runtime import ICalculationRuntime
    from mp_crm.records.models import ObjectDefinition


def require_runtime(
    definitions: list[ObjectDefinition], runtime: ICalculationRuntime | None
) -> None:
    if runtime is None and any(
        field.computed for item in definitions for field in item.fields
    ):
        error_message = "A calculation-enabled model requires the calculation runtime"
        raise CalculationError(error_message)
