"""Decode persisted jobs without exposing payloads in public status."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast

from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.models import HandlerKey, JobRecord

if TYPE_CHECKING:
    from datetime import datetime
    from uuid import UUID

    from sqlalchemy.engine import RowMapping


def job_from_row(row: RowMapping) -> JobRecord:
    context = ExecutionContext.decode(str(row["context_json"]))
    context.validate(job=True)
    return JobRecord(
        cast("UUID", row["id"]),
        HandlerKey(str(row["handler"]), int(row["handler_version"])),
        str(row["status"]),
        int(row["version"]),
        int(row["attempts"]),
        int(row["max_attempts"]),
        int(row["timeout_seconds"]),
        cast("datetime", row["run_at"]),
        cast("datetime", row["created_at"]),
        cast("datetime | None", row["finished_at"]),
        cast("str | None", row["failure_code"]),
        context,
        str(row["payload_json"]),
        int(row["processed"]),
        cast("int | None", row["total"]),
        cast("datetime | None", row["history_purged_at"]),
    )
