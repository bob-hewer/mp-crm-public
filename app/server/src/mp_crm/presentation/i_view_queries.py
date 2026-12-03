"""Persistence contract for scoped native view selection, not record mutation."""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from mp_crm.presentation.calendar_values import CalendarRange
    from mp_crm.presentation.query_models import (
        ColumnSummary,
        SelectedIds,
    )
    from mp_crm.presentation.specs import CalendarSpec
    from mp_crm.records.query import RecordQueryPlan


class IViewQueries(Protocol):
    async def kanban_columns(
        self,
        query: RecordQueryPlan,
        status: str,
        aggregate: str | None,
        operation: str = "sum",
    ) -> tuple[ColumnSummary, ...]: ...
    async def kanban_ids(
        self,
        query: RecordQueryPlan,
        status: str,
        option: str | None,
        limit: int,
        offset: int,
    ) -> SelectedIds: ...
    async def kanban_board_ids(
        self,
        query: RecordQueryPlan,
        status: str,
        options: tuple[str | None, ...],
        limit: int,
    ) -> dict[str | None, SelectedIds]: ...
    async def calendar_ids(
        self, query: RecordQueryPlan, spec: CalendarSpec, interval: CalendarRange
    ) -> SelectedIds: ...
    async def validate_timezone(self, name: str) -> None: ...
