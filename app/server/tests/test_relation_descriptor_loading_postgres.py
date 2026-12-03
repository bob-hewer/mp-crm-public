"""Real ASGI/PG workload for six rows and 2/10 visible relation descriptors.

Each HTTP request owns its own session/transaction. ASGI replay excludes browser,
network and proxy costs; request intervals and SQL overlap are measured separately.
Section timings are inclusive. IAM fence time includes the DB round trip, not a
direct lock-wait measurement. Parameters, account IDs and SQL text are not emitted.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections import Counter
from dataclasses import dataclass, field
from time import perf_counter, process_time
from typing import TYPE_CHECKING, cast

import httpx
import pytest
from sqlalchemy import event, text, update
from sqlalchemy.engine import Connection

from mp_crm.bootstrap import create_app
from mp_crm.core.configuration.resource_validation import translations
from mp_crm.core.execution.profiling import (
    RequestProfile,
    current_profile,
    measured,
)
from mp_crm.core.identity.record_accounts import RecordAccounts
from mp_crm.orm.auth.session_repository import SessionRepository
from mp_crm.orm.configuration.tables import resources
from mp_crm.orm.database import Database
from mp_crm.orm.identity.credential_repository import CredentialRepository
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_auth_postgres import login_client
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_loading_sql_baseline_postgres import benchmark_actor
from tests.test_relation_previews_batch_postgres import seed_edges

if TYPE_CHECKING:
    from dishka import AsyncContainer
    from sqlalchemy.engine import ExecutionContext

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ANCHOR = "DescriptorAnchor"
TARGET = "DescriptorTarget"
ROWS = 6
DESCRIPTORS = tuple(f"targets{index}" for index in range(10))
PROFILE_LOGGER = "uvicorn.error.mp_crm_request_profile"


def documents() -> list[dict[str, object]]:
    return [
        {
            "formatVersion": 2,
            "key": ANCHOR,
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                **{key: {"type": "relation_many"} for key in DESCRIPTORS},
            },
            "relations": {
                key: {
                    "kind": "many_to_many",
                    "sourceField": key,
                    "target": TARGET,
                }
                for key in DESCRIPTORS
            },
        },
        {
            "formatVersion": 2,
            "key": TARGET,
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "calculated": {
                    "type": "integer",
                    "storage": "virtual",
                    "formula": {"enabled": True, "expression": "1"},
                },
            },
        },
    ]


async def seed_shell_resources(harness: IdentityHarness) -> None:
    value = translations(
        {
            "ru": {
                "common": {
                    f"ui.fixture{index}": "Название настройки" for index in range(12)
                },
                "entities": {
                    ANCHOR: {
                        "singular": "Запись",
                        "plural": "Записи",
                        "fields": {
                            "name": "Название",
                            **dict.fromkeys(DESCRIPTORS, "Связанные записи"),
                        },
                    },
                    TARGET: {"fields": {"name": "Название", "calculated": "Расчет"}},
                },
            }
        },
        {ANCHOR: {"name", *DESCRIPTORS}, TARGET: {"name", "calculated"}},
    )
    async with harness.database.engine.begin() as connection:
        await connection.execute(
            update(resources)
            .where(resources.c.singleton == 1)
            .values(translations_json=json.dumps(value, ensure_ascii=False))
        )


@dataclass
class SqlOverlap:
    active: set[int] = field(default_factory=set[int])
    connections: set[Connection] = field(default_factory=set[Connection])
    physical_connections: set[int] = field(default_factory=set[int])
    maximum: int = 0

    def before(
        self,
        connection: Connection,
        _cursor: object,
        _statement: str,
        _parameters: object,
        context: ExecutionContext,
        _executemany: bool,  # noqa: FBT001 - positional event contract.
    ) -> None:
        if current_profile() is not None:
            self.active.add(id(context))
            self.connections.add(connection)
            self.physical_connections.add(id(connection.connection.dbapi_connection))
            self.maximum = max(self.maximum, len(self.active))

    def after(
        self,
        _connection: Connection,
        _cursor: object,
        _statement: str,
        _parameters: object,
        context: ExecutionContext,
        _executemany: bool,  # noqa: FBT001 - positional event contract.
    ) -> None:
        self.active.discard(id(context))


def install_auth_observers(patch: pytest.MonkeyPatch) -> None:
    """Bounded test-only timings; do not change the installed profiler contract."""
    patch.setattr(RecordAccounts, "get", measured("authLookup")(RecordAccounts.get))
    patch.setattr(
        SessionRepository,
        "get_by_token",
        measured("authLookup")(SessionRepository.get_by_token),
    )
    patch.setattr(
        SessionRepository,
        "get_authentication_state_by_token",
        measured("authLookup")(SessionRepository.get_authentication_state_by_token),
    )
    patch.setattr(
        SessionRepository,
        "has_csrf",
        measured("authLookup")(SessionRepository.has_csrf),
    )
    patch.setattr(
        CredentialRepository,
        "lock_administration",
        measured("iamFenceAcquire")(CredentialRepository.lock_administration),
    )
    original = RequestProfile.summary

    def summary(profile: RequestProfile) -> dict[str, object]:
        return original(profile) | {
            "authLookupMs": profile.sections.get("authLookup"),
            "iamFenceAcquireMs": profile.sections.get("iamFenceAcquire"),
        }

    patch.setattr(RequestProfile, "summary", summary)


def summaries(records: list[logging.LogRecord]) -> list[dict[str, object]]:
    return [
        cast("dict[str, object]", json.loads(record.getMessage()))
        for record in records
        if record.name == PROFILE_LOGGER
    ]


def number(value: object) -> float:
    assert isinstance(value, int | float)
    return float(value)


def aggregate(requests: list[dict[str, object]]) -> dict[str, object]:
    counts: Counter[str] = Counter()
    for request in requests:
        signatures = cast("list[dict[str, object]]", request["sqlSignatures"])
        for signature in signatures:
            counts[str(signature["signature"])] += int(number(signature["count"]))
    return {
        "sqlCount": sum(number(request["sqlCount"]) for request in requests),
        "sqlMsSum": round(sum(number(request["sqlMs"]) for request in requests), 3),
        "sqlSignatures": [
            {"signature": signature, "count": count}
            for signature, count in counts.most_common()
        ],
        "acquireMaxMs": max(number(request["acquireMs"]) for request in requests),
        "lockWaitMs": None,
        "poolWaitMs": None,
    }


async def replay_relations(  # noqa: PLR0913 - explicit isolated workload inputs.
    client: httpx.AsyncClient,
    database: Database,
    caplog: pytest.LogCaptureFixture,
    anchors: list[dict[str, str]],
    count: int,
    concurrency: int,
    regime: str,
) -> dict[str, object]:
    limit = asyncio.Semaphore(concurrency)
    timeline: list[dict[str, object]] = []
    active = maximum = 0
    overlap = SqlOverlap()
    engine = database.engine.sync_engine
    event.listen(engine, "before_cursor_execute", overlap.before)
    event.listen(engine, "after_cursor_execute", overlap.after)
    caplog.clear()
    started, cpu_started = perf_counter(), process_time()

    async def read(index: int) -> None:
        nonlocal active, maximum
        async with limit:
            began = (perf_counter() - started) * 1000
            active += 1
            maximum = max(maximum, active)
            try:
                response = await client.post(
                    f"/api/relations/{ANCHOR}/{DESCRIPTORS[index]}/previews",
                    json={
                        "anchors": anchors,
                        "direction": "forward",
                        "relatedObject": TARGET,
                    },
                )
                assert response.is_success, response.text
                payload = cast("dict[str, dict[str, object]]", response.json())
                assert len(payload) == ROWS
                assert all(number(page["total"]) == 1 for page in payload.values())
            finally:
                active -= 1
            timeline.append(
                {
                    "descriptor": index,
                    "startMs": round(began, 3),
                    "endMs": round((perf_counter() - started) * 1000, 3),
                    "responseBytes": len(response.content),
                    "correlation": response.headers["x-request-id"],
                }
            )

    try:
        await asyncio.gather(*(read(index) for index in range(count)))
    finally:
        event.remove(engine, "before_cursor_execute", overlap.before)
        event.remove(engine, "after_cursor_execute", overlap.after)
    elapsed = (perf_counter() - started) * 1000
    elapsed_cpu = (process_time() - cpu_started) * 1000
    measured_requests = summaries(caplog.records)
    assert len(measured_requests) == count
    by_correlation = {item["correlationId"]: item for item in measured_requests}
    for item in timeline:
        profile = by_correlation[item.pop("correlation")]
        item["request"] = {
            key: value for key, value in profile.items() if key != "correlationId"
        }
    assert overlap.active == set()
    assert maximum == min(count, concurrency)
    assert len(overlap.connections) == count
    return {
        "scenario": f"relation_descriptors{count}_{regime}",
        "concurrencyLimit": concurrency,
        "httpCount": count,
        "totalWallMs": round(elapsed, 3),
        "processCpuMs": round(elapsed_cpu, 3),
        "eventLoopCpuMs": None,
        "maxHttpInFlight": maximum,
        "maxSqlInFlight": overlap.maximum,
        "distinctTransactionConnections": len(overlap.connections),
        "distinctDbapiConnections": len(overlap.physical_connections),
        **aggregate(measured_requests),
        "timeline": sorted(timeline, key=lambda row: number(row["descriptor"])),
    }


async def replay_shell(
    client: httpx.AsyncClient, caplog: pytest.LogCaptureFixture, path: str
) -> dict[str, object]:
    caplog.clear()
    started = perf_counter()
    response = await client.get(path)
    assert response.is_success, response.text
    profiles = summaries(caplog.records)
    assert len(profiles) == 1
    return {
        "scenario": "preferences" if path.endswith("preferences") else "translations",
        "httpCount": 1,
        "totalWallMs": round((perf_counter() - started) * 1000, 3),
        "responseBytes": len(response.content),
        "request": {
            key: value for key, value in profiles[0].items() if key != "correlationId"
        },
    }


@pytest.mark.parametrize("count", [2, 10])
def test_relation_descriptor_loading(
    count: int, caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(harness, documents())
        await seed_shell_resources(harness)
        _, email = await benchmark_actor(harness, common_role=True)
        writer = await harness.container.get(RecordWriter)
        anchors = [
            await writer.create(ANCHOR, {"name": f"Anchor {index}"})
            for index in range(ROWS)
        ]
        target = await writer.create(TARGET, {"name": "Target"})
        pairs = tuple(
            (RecordReference(ANCHOR, row.id), RecordReference(TARGET, target.id))
            for row in anchors
        )
        for key in DESCRIPTORS:
            await seed_edges(harness, ANCHOR, key, pairs)
        settings = harness.settings.model_copy(
            update={"request_profiling_enabled": True}
        )
        assert not settings.cache_redis_url.get_secret_value()
        await harness.install_runtime()
        app = create_app(settings)
        container = cast("AsyncContainer", app.state.dishka_container)
        database = await container.get(Database)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=settings.auth_web_origin,
                headers={"Origin": settings.auth_web_origin},
                trust_env=False,
            ) as client,
        ):
            csrf, _ = await login_client(client, email)
            client.headers["X-CSRF-Token"] = csrf
            async with database.engine.connect() as connection:
                await connection.execute(text("SELECT 1"))
            caplog.set_level(logging.INFO, logger=PROFILE_LOGGER)
            with monkeypatch.context() as scoped:
                install_auth_observers(scoped)
                references = [
                    {"objectKey": ANCHOR, "recordId": str(row.id)} for row in anchors
                ]
                samples = [
                    await replay_relations(
                        client, database, caplog, references, count, limit, regime
                    )
                    for limit, regime in (
                        (count, "all_at_once"),
                        (2, "bounded2"),
                        (count, "all_at_once_warm"),
                    )
                ]
                samples.extend(
                    [
                        await replay_shell(client, caplog, "/api/ui/preferences"),
                        await replay_shell(client, caplog, "/api/ui/translations/ru"),
                    ]
                )
            print(  # noqa: T201 - explicit sanitized baseline.
                json.dumps(
                    {
                        "actor": "explicitly assigned Common",
                        "rows": ROWS,
                        "visibleDescriptors": count,
                        "configuredDescriptors": len(DESCRIPTORS),
                        "relatedObjectTypes": 1,
                        "cacheConsumers": "off",
                        "databasePoolSize": settings.database_pool_size,
                        "databaseMaxOverflow": settings.database_max_overflow,
                        "transport": "in-process ASGI; excludes network/proxy/browser",
                        "timings": "inclusive, not additive; auth lookup subset only",
                        "order": (
                            "parallel, bounded2, parallel warm; one pool prewarmed"
                        ),
                        "sessionTouch": "recent login; below touch interval",
                        "samples": samples,
                    }
                )
            )

    run_identity_scenario(scenario)
