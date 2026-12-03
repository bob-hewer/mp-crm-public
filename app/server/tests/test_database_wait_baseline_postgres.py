"""Separate fixture controls and server EXPLAIN timings, never fabricated waits."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
from dataclasses import dataclass, field
from itertools import pairwise
from time import perf_counter
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import event, func, select, text
from sqlalchemy.exc import TimeoutError as PoolTimeoutError
from sqlalchemy.pool import QueuePool

from mp_crm.core.config import Settings
from mp_crm.core.contracts import InactiveUnitOfWorkError, IUnitOfWork
from mp_crm.core.execution.profiling import current_profile, request_profile
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.database import Database
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.projection import RecordProjection
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.selection import RelatedToBatch
from mp_crm.relations.models import RecordReference
from tests.test_calculation_read_path_postgres import seed_project
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CONTROL_HOLD_SECONDS = 0.08
SAMPLE_INTERVAL_SECONDS = 0.01
RELATED_COUNT = 10
MIN_LOCK_SAMPLES = 2
LOCK_CONTROL_SQL_COUNT = 3
FENCE_SQL_COUNT = 2


def fixture_settings(**overrides: object) -> Settings:
    url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if url is None:
        pytest.skip("MP_CRM_TEST_DATABASE_URL must name disposable PostgreSQL")
    return Settings.model_validate({"env": "test", "database_url": url, **overrides})


def emit(case: str, metrics: dict[str, object]) -> None:
    print(json.dumps({"case": case, **metrics}))  # noqa: T201 - ignored baseline evidence


def number(value: object) -> float:
    assert isinstance(value, (int, float))
    return float(value)


@dataclass
class ReadSample:
    statement: str
    parameters: dict[str, object]
    started: float
    driver_ms: float = 0


class ReadProbe:
    def __init__(self) -> None:
        self.samples: dict[str, ReadSample] = {}
        self.pending: dict[int, ReadSample] = {}
        self.phase = "metadata"

    def started(
        self,
        _connection: Connection,
        _cursor: object,
        statement: str,
        parameters: object,
        context: ExecutionContext,
        many: bool,  # noqa: FBT001 - SQLAlchemy event signature
    ) -> None:
        if many or not statement.startswith("SELECT"):
            return
        if self.phase == "metadata":
            if "FROM mp_registry_object" in statement:
                kind = "metadataObjects"
            elif "FROM mp_registry_field" in statement:
                kind = "metadataFields"
            else:
                return
        elif self.phase == "record" and "FROM record_identity" in statement:
            kind = "recordList"
        elif self.phase == "relation" and "preview_anchor_id" in statement:
            kind = "relationPreview"
        else:
            return
        assert isinstance(parameters, dict)
        sample = ReadSample(
            statement, dict(cast("dict[str, object]", parameters)), perf_counter()
        )
        self.samples[kind] = sample
        self.pending[id(context)] = sample

    def finished(
        self,
        _connection: Connection,
        _cursor: object,
        _statement: str,
        _parameters: object,
        context: ExecutionContext,
        _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
    ) -> None:
        sample = self.pending.pop(id(context), None)
        if sample is not None:
            sample.driver_ms = (perf_counter() - sample.started) * 1000


async def explain_samples(
    harness: IdentityHarness, samples: dict[str, ReadSample]
) -> None:
    async with harness.database.engine.connect() as connection:
        for kind, sample in samples.items():
            # Replay only the captured read statements, never locks/writes.
            explained = await connection.exec_driver_sql(
                "EXPLAIN (ANALYZE, BUFFERS, TIMING FALSE, FORMAT JSON) "
                + sample.statement,
                sample.parameters,
            )
            payload: object = explained.scalar_one()
            assert isinstance(payload, list)
            [document] = cast("list[object]", payload)
            assert isinstance(document, dict)
            details = cast("dict[str, object]", document)
            plan = details["Plan"]
            assert isinstance(plan, dict)
            node = cast("dict[str, object]", plan)
            planning = number(details["Planning Time"])
            execution = number(details["Execution Time"])
            assert planning >= 0
            assert execution >= 0
            emit(
                f"explain/{kind}",
                {
                    "signature": hashlib.sha256(sample.statement.encode()).hexdigest(),
                    "driverWallMs": round(sample.driver_ms, 3),
                    "postgresExplainPlanningMs": planning,
                    "postgresExplainExecutionMs": execution,
                    "actualRows": node["Actual Rows"],
                    "sharedHitBlocks": node.get("Shared Hit Blocks", 0),
                    "sharedReadBlocks": node.get("Shared Read Blocks", 0),
                    "semantics": (
                        "Separate warm replay; includes EXPLAIN overhead; "
                        "no network or output transfer"
                    ),
                },
            )


def test_existing_read_selects_report_server_explain_time() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        project = await seed_project(harness, RELATED_COUNT)
        reader = await harness.container.get(RecordReader)
        registry = await harness.container.get(Registry)
        uow = await harness.container.get(IUnitOfWork)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        probe = ReadProbe()

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", probe.started)
        event.listen(engine, "after_cursor_execute", probe.finished)
        try:
            catalogue = await uow.execute(
                lambda: registry.catalogue(raw.session), read=True
            )
            definition = catalogue.objects[project.object_key]
            probe.phase = "record"
            rows = await reader.list(
                project.object_key,
                50,
                0,
                projection=RecordProjection(
                    definition.id, frozenset({definition.field("name").id})
                ),
            )
            assert len(rows) == 1
            probe.phase = "relation"
            target = catalogue.objects["CalcItem"]
            pages = await reader.related_previews(
                target.key,
                RelatedToBatch(
                    catalogue.relations.get("CalcItem", "project"),
                    (RecordReference(project.object_key, project.id),),
                    reverse=True,
                ),
                projection=RecordProjection(
                    target.id, frozenset({target.field("name").id})
                ),
            )
            assert pages[project.id].total == RELATED_COUNT
        finally:
            event.remove(engine, "before_cursor_execute", probe.started)
            event.remove(engine, "after_cursor_execute", probe.finished)
        assert set(probe.samples) == {
            "recordList",
            "relationPreview",
        }
        assert not probe.pending
        await explain_samples(harness, probe.samples)

    run_identity_scenario(scenario)


@dataclass
class PoolAttempt:
    started: float = 0
    finished: float = 0
    summary: dict[str, object] = field(default_factory=dict[str, object])


async def pool_contender(
    uow: SqlAlchemyUnitOfWork, began: asyncio.Event, attempt: PoolAttempt
) -> None:
    with request_profile() as profile:
        attempt.started = perf_counter()
        began.set()
        try:
            await uow.execute(lambda: uow.session.execute(select(1)), read=True)
        finally:
            attempt.finished = perf_counter()
            attempt.summary = profile.summary()


def pool_metrics(
    outcome: str, attempt: PoolAttempt, unavailable_end: float
) -> dict[str, object]:
    unavailable = (unavailable_end - attempt.started) * 1000
    assert unavailable > 0
    assert attempt.summary["poolWaitMs"] is None
    assert attempt.summary["lockWaitMs"] is None
    assert attempt.summary["sqlCount"] == (1 if outcome == "release" else 0)
    return {
        "poolUnavailableObservedMs": round(unavailable, 3),
        "acquireMs": attempt.summary["acquireMs"],
        "driverWallMs": attempt.summary["sqlMs"],
        "poolWaitMs": attempt.summary["poolWaitMs"],
        "warmNewConnections": 0,
        "semantics": (
            "Attempt interval with the only slot occupied; "
            "acquire also includes pre-ping and scheduling"
        ),
    }


@pytest.mark.parametrize("outcome", ["release", "cancel", "timeout"])
def test_warm_pool_unavailable_interval_is_not_pure_queue_wait(outcome: str) -> None:
    async def scenario() -> None:
        database = Database(
            fixture_settings(
                database_pool_size=1,
                database_max_overflow=0,
                database_pool_timeout_seconds=0.2,
                request_profiling_enabled=True,
            )
        )
        uow = SqlAlchemyUnitOfWork(database.session_factory)
        began = asyncio.Event()
        checkins: list[float] = []
        connects: list[object] = []
        attempt = PoolAttempt()

        def checkin(_connection: object, _entry: object) -> None:
            checkins.append(perf_counter())

        def connect(_connection: object, _entry: object) -> None:
            connects.append(_entry)

        task: asyncio.Task[None] | None = None
        try:
            async with database.engine.connect() as warmed:
                assert await warmed.scalar(select(1)) == 1
            event.listen(database.engine.sync_engine, "checkin", checkin)
            event.listen(database.engine.sync_engine, "connect", connect)
            async with database.engine.connect():
                pool = database.engine.pool
                assert isinstance(pool, QueuePool)
                assert pool.checkedout() == 1
                task = asyncio.create_task(pool_contender(uow, began, attempt))
                await asyncio.wait_for(began.wait(), 2)
                await asyncio.sleep(CONTROL_HOLD_SECONDS)
                assert not task.done()
                if outcome == "cancel":
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                elif outcome == "timeout":
                    with pytest.raises(PoolTimeoutError):
                        await asyncio.wait_for(task, 2)
                else:
                    assert attempt.summary == {}
            assert task is not None
            if outcome == "release":
                await asyncio.wait_for(task, 2)
            unavailable_end = checkins[0] if outcome == "release" else attempt.finished
            assert not connects
            assert (await uow.execute(lambda: uow.session.scalar(select(1)))) == 1
            assert pool.checkedout() == 0
            assert not connects
            emit(f"pool/{outcome}", pool_metrics(outcome, attempt, unavailable_end))
        finally:
            if task is not None and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            await database.close()

    asyncio.run(scenario())


@dataclass(frozen=True)
class WaitSample:
    started: float
    finished: float
    waiting: bool
    blockers: int


class FenceObservation:
    def __init__(self, uow: SqlAlchemyUnitOfWork, observer: Database) -> None:
        self.uow, self.observer = uow, observer
        self.pid: asyncio.Future[int] = asyncio.get_running_loop().create_future()
        self.lock_seen = asyncio.Event()
        self.done = asyncio.Event()
        self.samples: list[WaitSample] = []
        self.summary: dict[str, object] = {}
        self.started = self.finished = 0.0

    async def observe(self) -> None:
        backend = await self.pid
        assert current_profile() is None
        async with self.observer.engine.connect() as connection:
            await connection.execution_options(isolation_level="AUTOCOMMIT")
            while True:
                before = perf_counter()
                row = (
                    (
                        await connection.execute(
                            text(
                                (
                                    "SELECT wait_event_type, wait_event, "
                                    "pg_blocking_pids(pid) AS blockers "
                                    "FROM pg_stat_activity WHERE pid = :pid"
                                )
                            ),
                            {"pid": backend},
                        )
                    )
                    .mappings()
                    .one()
                )
                after = perf_counter()
                blocked: object = row["blockers"]
                assert isinstance(blocked, list)
                waiting = row["wait_event_type"] == "Lock"
                if waiting:
                    assert row["wait_event"] == "advisory"
                self.samples.append(
                    WaitSample(
                        before, after, waiting, len(cast("list[object]", blocked))
                    )
                )
                if sum(sample.waiting for sample in self.samples) >= MIN_LOCK_SAMPLES:
                    self.lock_seen.set()
                if self.done.is_set() and not waiting:
                    return
                await asyncio.sleep(SAMPLE_INTERVAL_SECONDS)

    async def wait(self) -> None:
        with request_profile() as profile:

            async def operation() -> None:
                backend = await self.uow.session.scalar(select(func.pg_backend_pid()))
                assert isinstance(backend, int)
                self.pid.set_result(backend)
                self.started = perf_counter()
                await lock_calculations(self.uow.session, shared=True)
                self.finished = perf_counter()

            try:
                await self.uow.execute(operation, read=True)
            finally:
                self.summary = profile.summary()
                self.done.set()


def report_lock_control(observation: FenceObservation) -> None:
    locked = [sample for sample in observation.samples if sample.waiting]
    assert len(locked) >= MIN_LOCK_SAMPLES
    assert all(sample.blockers == 1 for sample in locked)
    lower = max(0, (locked[-1].started - locked[0].finished) * 1000)
    upper = (observation.finished - observation.started) * 1000
    gaps = [
        following.started - prior.started
        for prior, following in pairwise(observation.samples)
    ]
    assert 0 <= lower <= upper
    assert observation.summary["sqlCount"] == LOCK_CONTROL_SQL_COUNT
    assert observation.summary["sqlIncomplete"] == 0
    assert observation.summary["lockWaitMs"] is None
    assert observation.summary["poolWaitMs"] is None
    emit(
        "calculationFence/sampled",
        {
            "observedLockSamples": len(locked),
            "lockWaitLowerBoundMs": round(lower, 3),
            "lockWaitUpperBoundMs": round(upper, 3),
            "fenceAcquireWallMs": round(upper, 3),
            "nominalSampleIntervalMs": SAMPLE_INTERVAL_SECONDS * 1000,
            "maximumSampleGapMs": round(max(gaps) * 1000, 3),
            "maximumObserverRoundtripMs": round(
                max(sample.finished - sample.started for sample in observation.samples)
                * 1000,
                3,
            ),
            "driverWallMs": observation.summary["sqlMs"],
            "lockWaitMs": observation.summary["lockWaitMs"],
            "semantics": (
                "One continuous advisory wait; lower uses confirmed "
                "observations, upper includes set_config/driver/scheduling"
            ),
        },
    )


def test_calculation_fence_wait_has_sampled_bounds_not_exact_wait_ms() -> None:
    async def scenario() -> None:
        database = Database(fixture_settings(request_profiling_enabled=True))
        observer = Database(fixture_settings(request_profiling_enabled=False))
        uow = SqlAlchemyUnitOfWork(database.session_factory)
        observation = FenceObservation(uow, observer)
        tasks: list[asyncio.Task[None]] = []
        try:
            async with database.engine.begin() as holder:
                await lock_calculations(holder)
                # Both tasks originate outside request_profile. Observer uses
                # its own non-profiled engine and never enters a request profile.
                tasks = [
                    asyncio.create_task(observation.observe()),
                    asyncio.create_task(observation.wait()),
                ]
                await asyncio.wait_for(observation.lock_seen.wait(), 2)
                await asyncio.sleep(CONTROL_HOLD_SECONDS)
            await asyncio.wait_for(asyncio.gather(*tasks), 2)
            report_lock_control(observation)
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await observer.close()
            await database.close()

    asyncio.run(scenario())


def report_callback(summary: dict[str, object], callback_ms: float) -> None:
    assert number(summary["wallMs"]) >= callback_ms
    assert summary["sqlCount"] == FENCE_SQL_COUNT
    assert summary["poolWaitMs"] is None
    assert summary["lockWaitMs"] is None
    emit(
        "afterSuccess/released",
        {
            "callbackMs": round(callback_ms, 3),
            "wallMs": summary["wallMs"],
            "acquireMs": summary["acquireMs"],
            "driverWallMs": summary["sqlMs"],
            "readerAcquiredFenceBeforeCallbackCompleted": True,
        },
    )


def test_after_success_delay_keeps_connection_and_fence_released() -> None:
    async def scenario() -> None:
        database = Database(
            fixture_settings(
                database_pool_size=1,
                database_max_overflow=0,
                request_profiling_enabled=True,
            )
        )
        writer = SqlAlchemyUnitOfWork(database.session_factory)
        reader = SqlAlchemyUnitOfWork(database.session_factory)
        callback_started = asyncio.Event()
        release_callback = asyncio.Event()
        summary: dict[str, object] = {}
        callback_at = callback_done = 0.0

        async def callback() -> None:
            nonlocal callback_at, callback_done
            with pytest.raises(InactiveUnitOfWorkError):
                _ = writer.session
            pool = database.engine.pool
            assert isinstance(pool, QueuePool)
            assert pool.checkedout() == 0
            callback_at = perf_counter()
            callback_started.set()
            await release_callback.wait()
            callback_done = perf_counter()

        async def write() -> None:
            nonlocal summary
            with request_profile() as profile:

                async def operation() -> None:
                    await lock_calculations(writer.session)
                    writer.defer_after_success(callback)

                await writer.execute(operation)
                summary = profile.summary()

        async def read() -> None:
            assert current_profile() is None
            await lock_calculations(reader.session, shared=True)
            assert await reader.session.scalar(select(1)) == 1

        task: asyncio.Task[None] | None = None
        try:
            task = asyncio.create_task(write())
            await asyncio.wait_for(callback_started.wait(), 2)
            await asyncio.wait_for(reader.execute(read, read=True), 2)
            assert not task.done()
            await asyncio.sleep(CONTROL_HOLD_SECONDS)
            release_callback.set()
            await asyncio.wait_for(task, 2)
            callback_ms = (callback_done - callback_at) * 1000
            report_callback(summary, callback_ms)
        finally:
            release_callback.set()
            if task is not None and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            await database.close()

    asyncio.run(scenario())
