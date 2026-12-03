"""Ephemeral calculated values with the exact dependency witnesses used for ACL."""

from dataclasses import dataclass

from mp_crm.calculations.engine import Witness
from mp_crm.records.models import ScalarValue


@dataclass(frozen=True, slots=True)
class CalculationPreview:
    values: dict[str, ScalarValue]
    witnesses: dict[str, frozenset[Witness]]
