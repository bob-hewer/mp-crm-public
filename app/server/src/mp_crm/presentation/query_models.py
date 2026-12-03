"""View query inputs and results independent of SQLAlchemy."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from datetime import date, datetime
    from decimal import Decimal


if TYPE_CHECKING:
    from uuid import UUID


@dataclass(frozen=True, slots=True)
class ColumnSummary:
    key: str | None
    count: int
    total: Decimal | int | str | date | datetime | None = None


@dataclass(frozen=True, slots=True)
class SelectedIds:
    ids: tuple[UUID, ...]
    has_more: bool = False
