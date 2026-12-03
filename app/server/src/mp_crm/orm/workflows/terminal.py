"""The queue's current delivery can determine a run's visible terminal state."""

from datetime import datetime

from sqlalchemy import case, func
from sqlalchemy.sql.elements import ColumnElement

from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.workflows.tables import runs

TERMINAL_STATUSES = ("succeeded", "failed", "cancelled")


def effective_status() -> ColumnElement[str]:
    return case(
        ((runs.c.status == "running") & jobs.c.status.is_not(None), jobs.c.status),
        else_=runs.c.status,
    )


def effective_finished_at() -> ColumnElement[datetime | None]:
    return case(
        (
            effective_status().in_(TERMINAL_STATUSES),
            func.coalesce(runs.c.finished_at, jobs.c.finished_at),
        ),
        else_=None,
    )
