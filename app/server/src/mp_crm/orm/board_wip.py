"""Admission to one board or column, with independent total and assignee limits."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import func, select

from mp_crm.records.errors import (
    BoardCapacityError,
    BoardPerformerCapacityError,
    ColumnCapacityError,
    ColumnPerformerCapacityError,
)
from mp_crm.records.storage import identity_table

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy import Table
    from sqlalchemy.ext.asyncio import AsyncSession

    from mp_crm.pipelines.models import Stage, WipLimits


@dataclass(frozen=True, slots=True)
class BoardPlacement:
    board: UUID
    stage: str
    board_field: str
    stage_field: str
    included: frozenset[str]
    previous_board: object
    previous_stage: object


async def check_board_limits(  # noqa: PLR0913 - data layout and proposed placement
    session: AsyncSession,
    record: UUID,
    data: Table,
    owner_edge: Table | None,
    placement: BoardPlacement,
    board_limits: WipLimits,
    stage: Stage,
    *,
    assigned: UUID | None,
    reassigned: bool,
    lock: bool,
) -> None:
    same_board = str(placement.previous_board) == str(placement.board)
    scopes = (
        (
            board_limits,
            placement.included,
            same_board and placement.previous_stage in placement.included,
            True,
        ),
        (
            stage,
            frozenset({placement.stage}),
            same_board and placement.previous_stage == placement.stage,
            False,
        ),
    )
    for limits, stages, retained, board_wide in scopes:
        total = limits.wip_limit if not retained else None
        per_owner = (
            limits.wip_limit_per_performer if reassigned or not retained else None
        )
        if placement.stage not in stages or (total is None and per_owner is None):
            continue
        if lock:
            # Taking the board lock first also orders multi-stage and owner writes.
            await session.execute(
                select(
                    func.pg_advisory_xact_lock(
                        int.from_bytes(placement.board.bytes[:8], signed=True)
                    )
                )
            )
        count = (
            select(func.count())
            .select_from(
                data.join(identity_table, identity_table.c.id == data.c.record_id)
            )
            .where(
                identity_table.c.deleted_at.is_(None),
                data.c.record_id != record,
                data.c[placement.board_field] == str(placement.board),
                data.c[placement.stage_field].in_(stages),
            )
        )
        if total is not None and (await session.scalar(count) or 0) >= total:
            if board_wide:
                raise BoardCapacityError
            raise ColumnCapacityError(stage.label, total)
        if assigned is not None and owner_edge is not None and per_owner is not None:
            owned = count.where(
                data.c.record_id.in_(
                    select(owner_edge.c.source_id).where(
                        owner_edge.c.target_id == assigned
                    )
                )
            )
            if (await session.scalar(owned) or 0) >= per_owner:
                if board_wide:
                    raise BoardPerformerCapacityError
                raise ColumnPerformerCapacityError
