"""Compatibility contract for authored CRM expression sources."""

from dataclasses import dataclass
from typing import Literal

from mp_crm.calculations.errors import CalculationError
from mp_crm.core.contracts.value_shapes import is_string_object

STRICT_EXPRESSION_VERSION: Literal[2] = 2


@dataclass(frozen=True, slots=True)
class ExpressionSource:
    source: str
    version: Literal[1, 2] = 1

    @property
    def strict_arithmetic(self) -> bool:
        return self.version == STRICT_EXPRESSION_VERSION

    @property
    def program_source(self) -> str:
        """A single block in a scalar source keeps its evaluated type."""
        body = self.source.strip()
        if self.strict_arithmetic and body.startswith("{{") and body.endswith("}}"):
            return body[2:-2].strip()
        return self.source


def parse_expression_source(value: object) -> ExpressionSource:
    if isinstance(value, str):
        return ExpressionSource(value)
    if (
        is_string_object(value)
        and set(value) == {"source", "version"}
        and isinstance(value["source"], str)
        and type(value["version"]) is int
        and value["version"] == STRICT_EXPRESSION_VERSION
    ):
        return ExpressionSource(value["source"], STRICT_EXPRESSION_VERSION)
    message = "Expected an expression string or a version 2 expression source"
    raise CalculationError(message)
