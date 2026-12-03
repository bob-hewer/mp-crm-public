"""Measurement contract tests with synthetic HTTP; no CRM stand or benchmark."""

from __future__ import annotations

import json
import threading
from collections import Counter
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from pathlib import Path

import httpx
import pytest

from tests.automation_f7_mixed import require_final
from tests.automation_f7_observation import RebuildBacklog, overlap
from tests.automation_f7_runtime import Artifact, StandError, object_value
from tests.automation_f7_workload import (
    ACTION_ID,
    LOAD_SECONDS,
    MIX,
    RATE,
    Sample,
    action_definition,
    compare,
    permissions,
    request_spec,
    send,
    summarize,
)


def test_rec_artifact_cannot_start_the_mixed_command() -> None:
    artifact = Artifact(
        "sha256:" + "1" * 64, "2" * 40, "rec", Path("unused"), "3" * 64, {}
    )
    with pytest.raises(StandError, match="final F6"):
        require_final(artifact)


def test_fixed_mix_uses_unique_source_versions_and_record_action_without_admin() -> (
    None
):
    requests = [request_spec(index, "a" * 64) for index in range(RATE * LOAD_SECONDS)]
    assert Counter(row.route for row in requests) == {
        "query": 2100,
        "detail": 600,
        "create": 900,
        "update": 2100,
        "action": 300,
    }
    updates = [row for row in requests if row.route == "update"]
    assert len({row.path for row in updates}) == len(updates)
    assert all(row.body and row.body["expectedVersion"] == 1 for row in updates)
    assert all(
        row.path.startswith("/api/workflow-actions/")
        for row in requests
        if row.route == "action"
    )
    assert all(not row["objectKey"].startswith("$admin.") for row in permissions())
    definition = action_definition()
    trigger = object_value(definition["trigger"])
    assert trigger["object_key"] == "F7Child"
    action = object_value(object_value(trigger["config"])["action"])
    assert action["scope"] == "record"
    with pytest.raises(StandError, match="sequence"):
        request_spec(RATE * LOAD_SECONDS, "a" * 64)


def test_action_transport_calls_one_real_route_and_keeps_logical_run_identity() -> None:
    observed: list[httpx.Request] = []

    def transport(request: httpx.Request) -> httpx.Response:
        observed.append(request)
        body: object = json.loads(request.content)
        values = object_value(body)
        assert values["objectKey"] == "F7Child"
        assert values["surface"] == "record"
        return httpx.Response(200, json={"runId": str(ACTION_ID), "status": "running"})

    with httpx.Client(
        base_url="http://127.0.0.1:12345", transport=httpx.MockTransport(transport)
    ) as client:
        result = send(client, request_spec(19, "a" * 64), 1, 2)
    assert len(observed) == 1
    assert observed[0].url.path == f"/api/workflow-actions/{ACTION_ID}/invoke"
    assert result.result_id == str(ACTION_ID)
    assert result.error is None


def test_http_error_is_retained_and_does_not_become_a_fast_success() -> None:
    with httpx.Client(
        base_url="http://127.0.0.1:12345",
        transport=httpx.MockTransport(
            lambda _: httpx.Response(503, json={"message": "synthetic refusal"})
        ),
    ) as client:
        result = send(client, request_spec(19, "a" * 64), 1, 2)
    assert result.status == HTTPStatus.SERVICE_UNAVAILABLE
    assert result.error == "HTTPStatusError"
    summary = object_value(summarize([result], 300)["action"])
    assert summary["successes"] == 0
    assert summary["p95_ms"] is None
    assert summary["errors"] == {"HTTPStatusError": 1}


def test_scheduled_latency_includes_dispatch_delay_and_missed_admission() -> None:
    slow = Sample(0, "update", 1_000_000, 501_000_000, 511_000_000, 0, 200, None)
    missed = Sample(1, "update", 2_000_000, 0, 3_000_000, 0, None, "in_flight_budget")
    summary = object_value(summarize([slow, missed], 300)["update"])
    assert summary["offered"] == len((slow, missed))
    assert summary["admitted"] == 1
    assert summary["successes"] == 1
    expected_scheduled_latency = 510.0
    assert summary["p95_ms"] == expected_scheduled_latency
    assert summary["errors"] == {"in_flight_budget": 1}


def test_route_percentiles_cannot_hide_slow_baseline_or_action_tail() -> None:
    baseline: dict[str, object] = {
        route: {"p95_ms": 100.0, "errors": {}}
        for route in (*dict.fromkeys(MIX), "overall")
    }
    mixed = dict(baseline)
    baseline["query"] = {"p95_ms": 800.0, "errors": {}}
    mixed["query"] = {"p95_ms": 801.0, "errors": {}}
    mixed["action"] = {"p95_ms": 700.0, "errors": {}}
    result = compare(baseline, mixed)
    assert object_value(result["query"])["degradation_pass"] is True
    assert object_value(result["query"])["baseline_p95_pass"] is False
    assert object_value(result["action"])["absolute_save_action_pass"] is False
    assert object_value(result["overall"])["degradation_pass"] is True


def job(start: datetime, end: datetime | None) -> dict[str, object]:
    return {
        "created_at": start.isoformat(),
        "finished_at": end.isoformat() if end else None,
    }


def test_full_window_outstanding_coverage_is_union_and_not_cpu_claim() -> None:
    start = datetime(2026, 10, 16, tzinfo=UTC)
    middle, end = start + timedelta(seconds=150), start + timedelta(seconds=300)
    result = overlap(
        [
            job(start - timedelta(seconds=1), middle),
            job(middle - timedelta(seconds=1), end + timedelta(seconds=1)),
        ],
        start,
        end,
    )
    assert result["outstanding_full_window"] is True
    assert result["covered_seconds"] == (end - start).total_seconds()
    assert result["gaps"] == []
    assert "not continuous CPU" in str(result["meaning"])


def test_short_overlap_and_internal_gap_are_not_certified_as_full_window() -> None:
    start = datetime(2026, 10, 16, tzinfo=UTC)
    end = start + timedelta(seconds=300)
    short = overlap([job(start, start + timedelta(seconds=30))], start, end)
    assert short["outstanding_full_window"] is False
    short_seconds = 30.0
    assert short["covered_seconds"] == short_seconds
    gap = overlap(
        [
            job(start, start + timedelta(seconds=30)),
            job(start + timedelta(seconds=31), None),
        ],
        start,
        end,
    )
    assert gap["outstanding_full_window"] is False
    assert gap["gaps"] == [
        {
            "start": (start + timedelta(seconds=30)).isoformat(),
            "end": (start + timedelta(seconds=31)).isoformat(),
            "seconds": 1.0,
        }
    ]


def test_background_rebuild_failure_is_joined_and_retained(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    admitted: list[str] = []
    observed = threading.Event()

    def transport(_: httpx.Request) -> httpx.Response:
        identity = str(len(admitted) + 1)
        admitted.append(identity)
        return httpx.Response(200, json={"created": True, "job": {"id": identity}})

    def fail(*_arguments: object) -> None:
        observed.set()
        message = "synthetic observer failure"
        raise RuntimeError(message)

    monkeypatch.setattr("tests.automation_f7_observation.job_states", fail)
    with httpx.Client(
        base_url="http://127.0.0.1:12345", transport=httpx.MockTransport(transport)
    ) as client:
        backlog = RebuildBacklog(client, "unused synthetic connection")
        backlog.start()
        try:
            assert observed.wait(timeout=1)
        finally:
            backlog.stop()
    assert admitted == ["1", "2"]
    assert backlog.error == "RuntimeError: synthetic observer failure"
