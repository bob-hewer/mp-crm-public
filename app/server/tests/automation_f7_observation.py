"""F7 durable backlog, server-clock overlap and read-only PostgreSQL evidence.

Only fixture setup uses native writes. Rebuild admission is always the installed
operator HTTP endpoint; this observer never inserts a durable job or checkpoint.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from datetime import UTC, datetime
from typing import TYPE_CHECKING, cast

import psycopg
from psycopg import sql

from tests.automation_f7_runtime import StandError, object_value, require
from tests.automation_f7_workload import percentile, response_object

if TYPE_CHECKING:
    from collections.abc import Sequence
    from pathlib import Path

    import httpx

BACKLOG = 2
POLL_SECONDS = 0.5
NORMAL_DUE_SECONDS = 5
FETCH_ROWS = 5_000


def server_now(raw_url: str) -> datetime:
    with psycopg.connect(raw_url, autocommit=True) as connection:
        row = connection.execute("SELECT clock_timestamp()").fetchone()
        require(
            row is not None and isinstance(row[0], datetime), "Missing PostgreSQL clock"
        )
        if row is None:
            message = "Missing PostgreSQL clock"
            raise StandError(message)
        return cast("datetime", row[0])


def job_states(
    raw_url: str, identities: Sequence[str]
) -> tuple[datetime, list[dict[str, object]]]:
    with psycopg.connect(raw_url, autocommit=True) as connection:
        row = connection.execute("SELECT clock_timestamp()").fetchone()
        require(
            row is not None and isinstance(row[0], datetime), "Missing PostgreSQL clock"
        )
        if row is None:
            message = "Missing PostgreSQL clock"
            raise StandError(message)
        clock = cast("datetime", row[0])
        rows = connection.execute(
            """
          SELECT json_build_object('id',j.id,'status',j.status,
            'created_at',j.created_at,
            'finished_at',j.finished_at,'processed',j.processed,
            'total',j.total,
            'run_at',j.run_at,'first_started_at',a.first_start,
            'last_started_at',a.last_start,
            'attempts',j.attempts,'failure_code',j.failure_code)
          FROM mp_durable_job j LEFT JOIN LATERAL (
            SELECT min(started_at) first_start,max(started_at) last_start
            FROM mp_job_attempt WHERE job_id=j.id) a ON true
          WHERE j.id=ANY(%s::uuid[]) ORDER BY j.created_at,j.id
        """,
            (list(identities),),
        ).fetchall()
    return clock, [object_value(row[0]) for row in rows]


class RebuildBacklog:
    """At most two outstanding real jobs; completed work alone permits a top-up."""

    def __init__(self, admin: httpx.Client, raw_url: str) -> None:
        self.admin, self.raw_url = admin, raw_url
        self.identities: list[str] = []
        self.active: set[str] = set()
        self.trace: list[dict[str, object]] = []
        self.error: str | None = None
        self._stop = threading.Event()
        self._thread = threading.Thread(
            target=self._observe, name="f7-rebuild", daemon=True
        )

    def _enqueue(self) -> None:
        response = response_object(
            self.admin.post(
                "/api/operations/jobs/calculation-rebuilds",
                json={
                    "objectKey": "F7Parent",
                    "fieldKey": "total",
                    "runAutomations": False,
                    "idempotencyKey": f"f7-rebuild-{len(self.identities)}",
                },
            )
        )
        require(
            response.get("created") is True, "Rebuild admission unexpectedly replayed"
        )
        job = object_value(response["job"])
        identity = str(job["id"])
        require(identity not in self.identities, "Rebuild admission reused a job")
        self.identities.append(identity)
        self.active.add(identity)
        require(len(self.active) <= BACKLOG, "Unbounded rebuild admission")
        self.trace.append(
            {"kind": "admitted", "monotonic_ns": time.monotonic_ns(), "job": job}
        )

    def start(self) -> None:
        for _ in range(BACKLOG):
            self._enqueue()
        self._thread.start()

    def _observe(self) -> None:
        try:
            while not self._stop.is_set():
                clock, jobs = job_states(self.raw_url, sorted(self.active))
                require(
                    len(jobs) == len(self.active), "An admitted rebuild disappeared"
                )
                self.trace.append(
                    {
                        "kind": "progress",
                        "server_clock": clock.isoformat(),
                        "monotonic_ns": time.monotonic_ns(),
                        "jobs": jobs,
                    }
                )
                for job in jobs:
                    require(
                        job["status"] not in {"failed", "cancelled"},
                        "Durable rebuild failed",
                    )
                    if job["status"] == "succeeded":
                        self.active.remove(str(job["id"]))
                while len(self.active) < BACKLOG and not self._stop.is_set():
                    self._enqueue()
                self._stop.wait(POLL_SECONDS)
        except Exception as exc:  # noqa: BLE001 - retain every background failure for the joining command.
            self.error = type(exc).__name__ + ": " + str(exc)[:400]
            self._stop.set()

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=30)
        require(not self._thread.is_alive(), "Backlog observer did not stop")


def instant(value: object) -> datetime:
    require(isinstance(value, str), "Missing server timestamp")
    result = datetime.fromisoformat(str(value))
    require(result.tzinfo is not None, "Server timestamp must include timezone")
    return result.astimezone(UTC)


def overlap(
    jobs: Sequence[dict[str, object]], start: datetime, end: datetime
) -> dict[str, object]:
    require(end > start, "Invalid observation window")
    intervals: list[tuple[datetime, datetime]] = []
    for job in jobs:
        beginning = max(start, instant(job["created_at"]))
        finish = min(end, instant(job["finished_at"])) if job["finished_at"] else end
        if finish > beginning:
            intervals.append((beginning, finish))
    cursor, covered = start, 0.0
    gaps: list[dict[str, object]] = []
    for beginning, finish in sorted(intervals):
        if beginning > cursor:
            gaps.append(
                {
                    "start": cursor.isoformat(),
                    "end": beginning.isoformat(),
                    "seconds": (beginning - cursor).total_seconds(),
                }
            )
        covered += max(0.0, (finish - max(cursor, beginning)).total_seconds())
        cursor = max(cursor, finish)
    if cursor < end:
        gaps.append(
            {
                "start": cursor.isoformat(),
                "end": end.isoformat(),
                "seconds": (end - cursor).total_seconds(),
            }
        )
    return {
        "server_start": start.isoformat(),
        "server_end": end.isoformat(),
        "window_seconds": (end - start).total_seconds(),
        "covered_seconds": covered,
        "outstanding_full_window": not gaps,
        "gaps": gaps,
        "meaning": (
            "At least one admitted unfinished durable rebuild; "
            "not continuous CPU execution"
        ),
    }


def queue_evidence(raw_url: str, start: datetime, end: datetime) -> dict[str, object]:
    """Due times of timer/step jobs are stable; repeated rebuild run_at is excluded."""
    with psycopg.connect(raw_url, autocommit=True) as connection:
        rows = connection.execute(
            """
          SELECT json_build_object('id',j.id,'handler',j.handler,'status',j.status,
            'run_at',j.run_at,'created_at',j.created_at,'finished_at',j.finished_at,
            'started_at',a.started_at,'failure_code',j.failure_code)
          FROM mp_durable_job j LEFT JOIN LATERAL (
            SELECT min(started_at) started_at FROM mp_job_attempt WHERE job_id=j.id
          ) a ON true
          WHERE j.handler IN ('workflow.timer','workflow.step')
            AND j.run_at >= %s AND j.run_at <= %s ORDER BY j.run_at,j.id
        """,
            (start, end),
        ).fetchall()
    jobs = [object_value(row[0]) for row in rows]
    lag = [
        (instant(job["started_at"]) - instant(job["run_at"])).total_seconds()
        for job in jobs
        if job["started_at"]
    ]
    return {
        "jobs": jobs,
        "started": len(lag),
        "never_started": [job["id"] for job in jobs if not job["started_at"]],
        "lag_p95_seconds": percentile(lag, 0.95) if lag else None,
        "lag_p99_seconds": percentile(lag, 0.99) if lag else None,
        "lag_max_seconds": max(lag) if lag else None,
        "due_start_pass": bool(lag)
        and len(lag) == len(jobs)
        and min(lag) >= 0
        and max(lag) <= NORMAL_DUE_SECONDS,
    }


def rebuild_attempts(
    raw_url: str, identities: Sequence[str], start: datetime, end: datetime
) -> list[dict[str, object]]:
    """Committed attempt ends inside the window prove actual bulk execution."""
    with psycopg.connect(raw_url, autocommit=True) as connection:
        rows = connection.execute(
            """
          SELECT json_build_object('job_id',job_id,'epoch',epoch,
            'started_at',started_at,'ended_at',ended_at,'outcome',outcome,
            'failure_code',failure_code)
          FROM mp_job_attempt WHERE job_id=ANY(%s::uuid[])
            AND ended_at >= %s AND ended_at <= %s ORDER BY ended_at,job_id,epoch
        """,
            (list(identities), start, end),
        ).fetchall()
    return [object_value(row[0]) for row in rows]


def fixture_fingerprint(raw_url: str) -> dict[str, str]:
    """Bounded streaming full logical rows, including all edges, before each phase."""
    digests: dict[str, str] = {}
    with psycopg.connect(raw_url) as connection:
        edge_rows = connection.execute(
            "SELECT tablename FROM pg_tables WHERE schemaname=current_schema() "
            "AND tablename LIKE 'rel_f7_parent_children_%'"
        ).fetchall()
        require(len(edge_rows) == 1, "Missing fixture relation storage")
        edge = str(edge_rows[0][0])
        statements: dict[str, sql.SQL | sql.Composed] = {
            "parents": sql.SQL(
                "SELECT row_to_json(t)::text FROM "
                '"record_F7Parent" t ORDER BY record_id'
            ),
            "children": sql.SQL(
                'SELECT row_to_json(t)::text FROM "record_F7Child" t ORDER BY record_id'
            ),
            "identities": sql.SQL(
                "SELECT row_to_json(t)::text FROM record_identity t ORDER BY id"
            ),
            "edges": sql.SQL(
                "SELECT row_to_json(t)::text FROM {} t ORDER BY source_id,target_id"
            ).format(sql.Identifier(edge)),
            "registry_objects": sql.SQL(
                "SELECT row_to_json(t)::text FROM mp_registry_object t ORDER BY id"
            ),
            "registry_fields": sql.SQL(
                "SELECT row_to_json(t)::text FROM mp_registry_field t ORDER BY id"
            ),
            "workflow_definitions": sql.SQL(
                "SELECT row_to_json(t)::text FROM mp_workflow t ORDER BY id"
            ),
            "workflow_versions": sql.SQL(
                "SELECT row_to_json(t)::text FROM mp_workflow_version t ORDER BY id"
            ),
        }
        for key, statement in statements.items():
            digest = hashlib.sha256()
            with connection.cursor(name="f7_" + key) as cursor:
                cursor.execute(statement)
                while rows := cursor.fetchmany(FETCH_ROWS):
                    for row in rows:
                        digest.update(str(row[0]).encode())
                        digest.update(b"\n")
            digests[key] = digest.hexdigest()
    return digests


def write_json(path: Path, value: object) -> None:
    path.write_text(json.dumps(value, indent=2, default=str), encoding="utf-8")
