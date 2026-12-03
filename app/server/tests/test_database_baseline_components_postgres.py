"""Bounded DB-01 calculation/application components, distinct from wait controls.

Server EXPLAIN replay and sampled/controlled waits live in the existing wait
fixture. These are separate measurement kinds, not an additive request breakdown.
"""

from __future__ import annotations

import json
from decimal import Decimal
from statistics import median
from time import get_clock_info, perf_counter, process_time
from typing import TYPE_CHECKING, Literal

import pytest
from sqlalchemy import event

from mp_crm.bootstrap.container import create_container
from mp_crm.core.execution.profiling import (
    RequestProfile,
    current_profile,
    request_profile,
)
from mp_crm.records.reader import RecordReader
from tests.test_calculation_read_path_postgres import seed_project
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from sqlalchemy.engine import Connection

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
REPETITIONS = 20
RELATED_COUNT = 10
CENTRAL_VALUE = Decimal("2.50")
QueryShape = tuple[tuple[str, int], ...]


def query_shape(profile: RequestProfile) -> QueryShape:
    return tuple(sorted((key, sample.count) for key, sample in profile.sql.items()))


async def verify_clean_query_shape(
    harness: IdentityHarness,
    operation: Callable[[], Awaitable[tuple[RecordResult, ...]]],
) -> QueryShape:
    """Verify SQL after the CPU batch; no observer runs during that batch."""
    capture = RequestProfile()

    def started(
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        context: object,
        _many: object,
    ) -> None:
        capture.sql_started(context, statement)

    def finished(
        _connection: Connection,
        _cursor: object,
        _statement: str,
        _parameters: object,
        context: object,
        _many: object,
    ) -> None:
        capture.sql_finished(context)

    engine = harness.database.engine.sync_engine
    event.listen(engine, "before_cursor_execute", started)
    event.listen(engine, "after_cursor_execute", finished)
    try:
        assert current_profile() is None
        await operation()
        assert capture.pending_sql == {}
        return query_shape(capture)
    finally:
        event.remove(engine, "before_cursor_execute", started)
        event.remove(engine, "after_cursor_execute", finished)


def cpu_sample(elapsed_ms: float) -> dict[str, object]:
    assert elapsed_ms >= 0
    clock = get_clock_info("process_time")
    return {
        "processCpuMs": round(elapsed_ms, 3) if elapsed_ms > 0 else None,
        "cpuClockDeltaMs": round(elapsed_ms, 3),
        "cpuMeasurementStatus": (
            "measured_whole_process_batch"
            if elapsed_ms > 0
            else "clock_reported_zero_cpu_not_resolved"
        ),
        "cpuClockImplementation": clock.implementation,
        "cpuAdvertisedResolutionSeconds": clock.resolution,
        "cpuLimits": (
            "Whole Python process, including driver/result checks/fixture overhead; "
            "not per-request or event-loop CPU; Windows samples may be quantized"
        ),
    }


def profile_metrics(profiles: list[RequestProfile]) -> dict[str, object]:
    assert len(profiles) == REPETITIONS
    shapes = [query_shape(profile) for profile in profiles]
    assert all(shape == shapes[0] for shape in shapes)
    summaries = [profile.summary() for profile in profiles]
    calculations = [profile.sections["calculation"] for profile in profiles]
    acquisitions = [profile.sections["acquire"] for profile in profiles]
    assert all(value > 0 for value in calculations)
    assert all(value >= 0 for value in acquisitions)
    assert all(summary["sqlIncomplete"] == 0 for summary in summaries)
    assert all(summary["poolWaitMs"] is None for summary in summaries)
    assert all(summary["lockWaitMs"] is None for summary in summaries)
    return {
        "measurementKind": "profiled_canonical_calculation_read_batch",
        "sqlCountPerOperation": sum(count for _signature, count in shapes[0]),
        "sqlCountBatch": sum(
            sum(sample.count for sample in p.sql.values()) for p in profiles
        ),
        "sqlSignatures": [
            {"signature": signature, "countPerOperation": count}
            for signature, count in shapes[0]
        ],
        "repeatedSqlSignaturesPerOperation": [
            {"signature": signature, "count": count}
            for signature, count in shapes[0]
            if count > 1
        ],
        "sqlDriverWallBatchMs": round(
            sum(sample.total_ms for p in profiles for sample in p.sql.values()), 3
        ),
        "calculationInclusiveWallBatchMs": round(sum(calculations), 3),
        "calculationInclusiveWallMedianMs": round(median(calculations), 3),
        "calculationInclusiveWallPerOperationMs": [
            round(value, 3) for value in calculations
        ],
        "acquireWallBatchMs": round(sum(acquisitions), 3),
        "pureRequestPoolWaitMs": None,
        "pureRequestLockWaitMs": None,
        "perRequestApplicationCpuMs": None,
        "limits": (
            "Calculation includes metadata/datasource SQL; acquire includes "
            "checkout/setup/pre-ping; driver wall includes server/scheduling. "
            "These inclusive times must not be added or subtracted as CPU. "
            "Profiler summaries are inspected after the measured batch."
        ),
    }


@pytest.mark.parametrize("path", ["list", "detail"])
def test_canonical_calculation_application_component_bundle(
    path: Literal["list", "detail"],
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        assert not harness.settings.cache_redis_url.get_secret_value()
        assert not harness.settings.cache_policy_inputs_enabled
        assert not harness.settings.request_profiling_enabled
        project = await seed_project(harness, RELATED_COUNT)
        clean_reader = await harness.container.get(RecordReader)
        profiled = create_container(
            harness.settings.model_copy(update={"request_profiling_enabled": True})
        )

        def operation(
            reader: RecordReader,
        ) -> Callable[[], Awaitable[tuple[RecordResult, ...]]]:
            async def read() -> tuple[RecordResult, ...]:
                if path == "list":
                    return tuple(await reader.list(project.object_key, 50, 0))
                return (await reader.get(project.object_key, project.id),)

            return read

        try:
            profiled_reader = await profiled.get(RecordReader)
            clean_operation = operation(clean_reader)
            profiled_operation = operation(profiled_reader)
            [expected] = await clean_operation()
            assert expected.id == project.id
            assert expected.values["paidTotal"] == CENTRAL_VALUE * (RELATED_COUNT // 2)
            assert expected.values["total"] == CENTRAL_VALUE * RELATED_COUNT
            assert expected.values["count"] == RELATED_COUNT
            names = expected.values["names"]
            assert isinstance(names, tuple)
            assert len(names) == RELATED_COUNT
            # Canonical lookup order follows record UUIDs, not fixture insertion.
            assert set(names) == {f"Item {index}" for index in range(RELATED_COUNT)}
            with request_profile():
                assert await profiled_operation() == (expected,)

            profiles: list[RequestProfile] = []
            observed_started, observed_cpu = perf_counter(), process_time()
            for _ in range(REPETITIONS):
                with request_profile() as profile:
                    assert await profiled_operation() == (expected,)
                profiles.append(profile)
            observed_wall_ms = (perf_counter() - observed_started) * 1000
            observed_cpu_ms = (process_time() - observed_cpu) * 1000

            assert current_profile() is None
            clean_started, clean_cpu = perf_counter(), process_time()
            for _ in range(REPETITIONS):
                assert await clean_operation() == (expected,)
            clean_wall_ms = (perf_counter() - clean_started) * 1000
            clean_cpu_ms = (process_time() - clean_cpu) * 1000
            assert current_profile() is None

            # Check the clean operation's SQL outside the observer-free CPU window.
            clean_shape = await verify_clean_query_shape(harness, clean_operation)
            assert clean_shape == query_shape(profiles[0])
            assert sum(sample.count for sample in profiles[0].sql.values()) > 0
            metrics = profile_metrics(profiles)
            print(  # noqa: T201 - scoped baseline JSON, no SQL text/parameters/record IDs.
                json.dumps(
                    {
                        "case": f"calculationApplication/{path}",
                        "repetitions": REPETITIONS,
                        "relatedRecords": RELATED_COUNT,
                        "fixture": (
                            "existing seed_project / "
                            "CalcProject paidTotal virtual rollup"
                        ),
                        "cacheConsumers": "off",
                        "resultAndQueryShapesEqual": True,
                        "profiled": {
                            "wallMs": round(observed_wall_ms, 3),
                            **cpu_sample(observed_cpu_ms),
                            **metrics,
                        },
                        "observerFree": {
                            "measurementKind": "observer_free_whole_process_cpu_batch",
                            "wallMs": round(clean_wall_ms, 3),
                            **cpu_sample(clean_cpu_ms),
                            "sqlShapeVerifiedAfterBatch": True,
                            "pureRequestPoolWaitMs": None,
                            "pureRequestLockWaitMs": None,
                            "perRequestApplicationCpuMs": None,
                        },
                        "measurementRelationship": (
                            "Separate warm executions; process CPU, driver wall, "
                            "calculation wall and wait controls are distinct kinds, "
                            "not an additive breakdown or a claimed speedup"
                        ),
                    }
                )
            )
        finally:
            await profiled.close()

    run_identity_scenario(scenario)
