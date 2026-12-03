"""Opt-in paired F7 HTTP benchmark, gated on a coordinator-frozen final-F6 image.

Preparation unit tests never call this command. Seed writes target fresh private
Docker PostgreSQL only; every measured mutation uses installed HTTP/worker paths.
"""

from __future__ import annotations

import argparse
import resource
import sys
import threading
import time
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path
from typing import TYPE_CHECKING, cast
from uuid import UUID

import psycopg
from psycopg import sql

from tests.automation_f7_observation import (
    RebuildBacklog,
    fixture_fingerprint,
    job_states,
    overlap,
    queue_evidence,
    rebuild_attempts,
    server_now,
    write_json,
)
from tests.automation_f7_runtime import (
    CAPS,
    Artifact,
    Runtime,
    cpu_percent,
    object_value,
    require,
)
from tests.automation_f7_seed import ROWS_PER_OBJECT, publish_documents, seed
from tests.automation_f7_workload import (
    LOAD_SECONDS,
    MIX,
    ORDINARY_EMAIL,
    RATE,
    client_for,
    compare,
    drive,
    login,
    ordinary_preflight,
    prepare_acl,
    read_only_warmup,
    replay_actions,
    response_object,
)

if TYPE_CHECKING:
    import httpx

SCHEDULES = 20
SCHEDULE_INTERVAL = 60
DRAIN_SECONDS = 600
ACTION_QUANTITY = 7


def require_final(artifact: Artifact) -> None:
    require(
        artifact.phase == "final_f6", "Mixed measurement requires final F6 artifact"
    )


def host_peak_rss() -> int:
    require(sys.platform == "linux", "Host RSS probe requires Linux or WSL")
    # Linux reports the lifetime maximum in KiB. The result uses bytes.
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024


def clone_seed(runtime: Runtime) -> dict[str, dict[str, str]]:
    runtime.command("stop", "api", "worker", "publisher")
    raw = runtime.raw_database_url("postgres")
    with psycopg.connect(raw, autocommit=True) as connection:
        sessions = connection.execute(
            "SELECT count(*) FROM pg_stat_activity WHERE datname='f7'"
        ).fetchone()
        require(sessions == (0,), "Seed database is not quiescent")
        for name in ("f7_baseline", "f7_mixed"):
            # Names are a fixed allowlist inside this fresh private PostgreSQL.
            connection.execute(
                sql.SQL("CREATE DATABASE {} TEMPLATE f7 OWNER f7_owner").format(
                    sql.Identifier(name)
                )
            )
    fingerprints = {
        name: fixture_fingerprint(runtime.raw_database_url(name))
        for name in ("f7", "f7_baseline", "f7_mixed")
    }
    require(
        fingerprints["f7"] == fingerprints["f7_baseline"] == fingerprints["f7_mixed"],
        "Baseline/mixed initial rows differ",
    )
    return fingerprints


def configure_schedules(
    admin: httpx.Client, raw_url: str, actor: str
) -> list[dict[str, object]]:
    # Phase-relative schedule origin is intentionally absent from baseline.
    start = server_now(raw_url) + timedelta(seconds=15)
    definitions: list[dict[str, object]] = []
    for index in range(SCHEDULES):
        identity = UUID(f"f7000003-0000-0000-0000-{index:012x}")
        timer: dict[str, object] = {
            "actorId": actor,
            "startAt": start.isoformat(),
            "intervalSeconds": SCHEDULE_INTERVAL,
        }
        definition: dict[str, object] = {
            "name": f"F7 interval {index}",
            "trigger": {
                "kind": "schedule",
                "object_key": "F7Child",
                "config": {"timer": timer},
            },
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "End",
                        "config": {"result": {"$ref": "input.scheduledAt"}},
                    },
                ],
                "edges": [{"source": "start", "target": "end"}],
            },
        }
        path = "/api/workflows/" + str(identity)
        response_object(
            admin.post(
                path,
                json={
                    "expected_revision": 0,
                    "name": definition["name"],
                    "draft": definition,
                },
            )
        )
        publication = response_object(
            admin.post(path + "/publish", json={"expected_revision": 1})
        )
        definitions.append(
            {"workflow_id": str(identity), "timer": timer, "publication": publication}
        )
    require(
        server_now(raw_url) < start,
        "Schedule setup crossed its declared first due time",
    )
    return definitions


class Sampler:
    def __init__(self, runtime: Runtime) -> None:
        self.runtime = runtime
        self.rows: list[dict[str, object]] = []
        self.error: str | None = None
        self._stop = threading.Event()
        self._thread = threading.Thread(
            target=self._sample, name="f7-counters", daemon=True
        )
        self.first = runtime.capture()

    def _sample(self) -> None:
        try:
            while not self._stop.is_set():
                current = self.runtime.capture()
                self.rows.append(
                    {
                        "monotonic_ns": time.monotonic_ns(),
                        "containers": {
                            name: {"monotonic": moment, **asdict(counters)}
                            for name, (moment, counters) in current.items()
                        },
                        "database": self.runtime.database_stats(),
                    }
                )
                require(
                    all(value.oom_kills == 0 for _, value in current.values()),
                    "A measured container was OOM killed",
                )
                self._stop.wait(5)
        except Exception as exc:  # noqa: BLE001 - report every background observer failure in retained evidence.
            self.error = type(exc).__name__ + ": " + str(exc)[:400]
            self._stop.set()

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> dict[str, object]:
        self._stop.set()
        self._thread.join(timeout=30)
        require(not self._thread.is_alive(), "Metric sampler did not stop")
        last = self.runtime.capture()
        return {
            "error": self.error,
            "samples": self.rows,
            "mean_cpu_percent_one_core": {
                name: cpu_percent(
                    self.first[name][1],
                    last[name][1],
                    last[name][0] - self.first[name][0],
                )
                for name in CAPS
            },
        }


def wait_due_drain(raw_url: str) -> dict[str, object]:
    started, count = time.monotonic(), -1
    deadline = started + DRAIN_SECONDS
    with psycopg.connect(raw_url, autocommit=True) as connection:
        while time.monotonic() < deadline:
            row = connection.execute(
                "SELECT count(*) FROM mp_durable_job "
                "WHERE status IN ('queued','running') "
                "AND run_at<=clock_timestamp()"
            ).fetchone()
            require(row is not None, "Missing queue drain sample")
            if row is not None:
                count = int(row[0])
            if count == 0:
                break
            time.sleep(0.5)
    return {
        "seconds": time.monotonic() - started,
        "outstanding_due": count,
        "deadline_seconds": DRAIN_SECONDS,
        "passed": count == 0,
    }


def validate_after(
    admin: httpx.Client,
    raw_url: str,
    samples: list[dict[str, object]],
    ordinary_actor: str,
) -> dict[str, object]:
    succeeded = [row for row in samples if row["error"] is None]
    creates = [row for row in succeeded if row["route"] == "create"]
    actions = [row for row in succeeded if row["route"] == "action"]
    action_records: set[str] = set()
    for row in actions:
        run = response_object(admin.get("/api/workflow-runs/" + str(row["result_id"])))
        require(
            run.get("actorId") == ordinary_actor,
            "Record Action did not retain its ordinary execution actor",
        )
        require(
            run.get("status") == "succeeded", "Accepted ordinary Action did not finish"
        )
        result = object_value(run["result"])
        identity = str(UUID(str(result.get("id"))))
        require(
            object_value(result["values"]).get("quantity") == ACTION_QUANTITY,
            "Action graph stored wrong output",
        )
        action_records.add(identity)
    require(
        len(action_records) == len(actions),
        "Different Action runs shared a create effect",
    )
    with psycopg.connect(raw_url, autocommit=True) as connection:
        count = connection.execute('SELECT count(*) FROM "record_F7Child"').fetchone()
        require(
            count == (ROWS_PER_OBJECT + len(creates) + len(actions),),
            "Unexpected or duplicate child records",
        )
        edge = connection.execute(
            "SELECT tablename FROM pg_tables WHERE schemaname=current_schema() "
            "AND tablename LIKE 'rel_f7_parent_children_%'"
        ).fetchall()
        require(len(edge) == 1, "Missing fixture relation table")
        bad = connection.execute(
            sql.SQL(
                'SELECT count(*) FROM (SELECT p.record_id FROM "record_F7Parent" p '
                "JOIN {} e ON e.source_id=p.record_id "
                'JOIN "record_F7Child" c ON c.record_id=e.target_id '
                "GROUP BY p.record_id,p.total HAVING p.total<>sum(c.quantity)) AS bad"
            ).format(sql.Identifier(str(edge[0][0])))
        ).fetchone()
        pending = connection.execute(
            "SELECT count(*) FROM mp_calculation_pending"
        ).fetchone()
    require(bad == (0,), "Stored rollups differ from all actual child/edge values")
    require(pending == (0,), "Rebuild left pending calculation markers")
    return {
        "post_creates": len(creates),
        "action_runs": len(actions),
        "unique_action_records": len(action_records),
        "incorrect_stored_rollups": 0,
        "pending_calculation_markers": 0,
    }


def measure_phase(
    runtime: Runtime, name: str, ordinary_password: str, expected: dict[str, str]
) -> dict[str, object]:
    database = "f7_" + name
    require(
        fixture_fingerprint(runtime.raw_database_url(database)) == expected,
        "Phase no longer matches the paired initial snapshot",
    )
    runtime.select_database(database)
    raw_url = runtime.raw_database_url()
    origin = f"http://127.0.0.1:{runtime.port}"
    with client_for(origin) as admin, client_for(origin) as ordinary:
        login(admin, "f7-admin@example.test", runtime.passwords["administrator"])
        user = login(ordinary, ORDINARY_EMAIL, ordinary_password)
        preflight = ordinary_preflight(ordinary)
        revision = str(preflight["model_revision"])
        read_only_warmup(ordinary)
        schedules = (
            configure_schedules(admin, raw_url, str(user["id"]))
            if name == "mixed"
            else []
        )
        backlog = RebuildBacklog(admin, raw_url) if name == "mixed" else None
        sampler = Sampler(runtime)
        initial_processed = 0
        if backlog:
            backlog.start()
            _, initial_jobs = job_states(raw_url, backlog.identities)
            initial_processed = sum(int(str(job["processed"])) for job in initial_jobs)
        sampler.start()
        start = server_now(
            raw_url
        )  # Conservative server bounds enclose every HTTP request.
        try:
            load = drive(ordinary, revision)
        finally:
            end = server_now(raw_url)
            if backlog:
                backlog.stop()
            resource_metrics = sampler.stop()
        write_json(runtime.root / (name + "-load.json"), load)
        write_json(runtime.root / (name + "-resources.json"), resource_metrics)
        require(resource_metrics["error"] is None, "Resource sampler failed")
        bulk: dict[str, object] | None = None
        if backlog:
            _, jobs = job_states(raw_url, backlog.identities)
            bulk = {
                "trace": backlog.trace,
                "jobs": jobs,
                "error": backlog.error,
                "initial_processed": initial_processed,
                "processed_during_window": sum(
                    int(str(job["processed"])) for job in jobs
                )
                - initial_processed,
                "overlap": overlap(jobs, start, end),
                "attempts_committed_in_window": rebuild_attempts(
                    raw_url, backlog.identities, start, end
                ),
            }
            write_json(runtime.root / "mixed-rebuild.json", bulk)
            require(backlog.error is None, "Rebuild observer failed")
        drain = wait_due_drain(raw_url)
        samples = [object_value(row) for row in cast("list[object]", load["samples"])]
        actions_replayed = replay_actions(ordinary, revision, samples)
        validation = validate_after(admin, raw_url, samples, str(user["id"]))
        due = queue_evidence(raw_url, start, end)
        result: dict[str, object] = {
            "preflight": preflight,
            "snapshot": expected,
            "summary": load["summary"],
            "schedules": schedules,
            "resources": resource_metrics,
            "drain": drain,
            "due": due,
            "bulk": bulk,
            "validation": validation,
            "action_replays_same_run": actions_replayed,
            "server_start": start.isoformat(),
            "server_end": end.isoformat(),
        }
        write_json(runtime.root / (name + "-result.json"), result)
        (runtime.root / (name + "-logs.txt")).write_text(
            runtime.command("logs", "--no-color", "api", "worker"), encoding="utf-8"
        )
        return result


def accepted(
    baseline: dict[str, object], mixed: dict[str, object]
) -> tuple[bool, dict[str, object]]:
    comparison = compare(
        object_value(baseline["summary"]), object_value(mixed["summary"])
    )
    bulk = object_value(mixed["bulk"])
    coverage = object_value(bulk["overlap"])
    attempts = [
        object_value(row)
        for row in cast("list[object]", bulk["attempts_committed_in_window"])
    ]
    positive_progress = int(str(bulk["processed_during_window"])) > 0 and any(
        attempt["outcome"] in {"checkpoint", "succeeded"} for attempt in attempts
    )
    checks = {
        "route_budgets": all(
            object_value(row)["degradation_pass"] is True
            and object_value(row)["baseline_p95_pass"] is True
            and object_value(row)["zero_errors"] is True
            and object_value(row)["absolute_save_action_pass"] is not False
            for row in comparison.values()
        ),
        "normal_due_start": all(
            object_value(phase["due"])["due_start_pass"] is True
            for phase in (baseline, mixed)
        ),
        "queue_drained": all(
            object_value(phase["drain"])["passed"] is True
            for phase in (baseline, mixed)
        ),
        "full_window_outstanding_rebuild": coverage["outstanding_full_window"] is True,
        "positive_rebuild_progress": positive_progress,
    }
    return all(checks.values()), {"checks": checks, "route_comparison": comparison}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifact", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    artifact = Artifact.read(args.artifact)
    require_final(artifact)  # Before any Docker probe/resource or measurement.
    runtime = Runtime(artifact, args.output)
    ordinary_password = runtime.passwords["administrator"] + "-ordinary"
    try:
        runtime.prepare()
        runtime.start()
        runtime.command("up", "-d", "publisher")
        with client_for(f"http://127.0.0.1:{runtime.port}") as admin:
            login(admin, "f7-admin@example.test", runtime.passwords["administrator"])
            publication = publish_documents(admin)
            acl = prepare_acl(admin, ordinary_password)
        seed_trace: list[dict[str, object]] = []
        fixture = seed(runtime.raw_database_url(), progress=seed_trace.append)
        fixture["host_process_lifetime_peak_rss_bytes"] = host_peak_rss()
        write_json(
            runtime.root / "fixture.json",
            {
                "publication": publication,
                "acl": acl,
                "seed": fixture,
                "progress": seed_trace,
            },
        )
        fingerprints = clone_seed(runtime)
        write_json(runtime.root / "paired-snapshots.json", fingerprints)
        baseline = measure_phase(
            runtime, "baseline", ordinary_password, fingerprints["f7"]
        )
        mixed = measure_phase(runtime, "mixed", ordinary_password, fingerprints["f7"])
        passed, checks = accepted(baseline, mixed)
        write_json(
            runtime.root / "paired-result.json",
            {
                "passed": passed,
                **checks,
                "image_id": artifact.image_id,
                "source_revision": artifact.source_revision,
                "manifest_sha256": artifact.manifest_sha256,
                "offered_rate": RATE,
                "window_seconds": LOAD_SECONDS,
                "mix": MIX,
                "intentional_phase_difference": (
                    "Baseline has no schedules/rebuild; mixed has 20 interval "
                    "schedules and bounded force-rebuild backlog 2"
                ),
                "baseline": baseline,
                "mixed": mixed,
            },
        )
        require(
            passed,
            "Frozen F7 paired run failed a declared hypothesis; evidence retained",
        )
    except Exception as exc:
        write_json(
            runtime.root / "failure.json",
            {
                "error": type(exc).__name__,
                "message": str(exc)[:1000],
            },
        )
        raise
    finally:
        runtime.cleanup()


if __name__ == "__main__":
    main()
