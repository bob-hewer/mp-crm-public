"""Redis-free grouped-preview and root-hydration scaling on real PostgreSQL.

In-process ASGI timings exclude browser, network, proxy and WSS. SQL intervals
include driver/event-loop resumption; they are not pure PostgreSQL CPU timings.
Bulk inserts only seed isolated fixtures through existing storage constraints.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections import Counter
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from statistics import median
from time import perf_counter
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import event, update

from mp_crm.bootstrap import create_app
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.database import Database
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.graph import RelationGraph
from tests.test_auth_postgres import ORIGIN, login_client
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_relation_previews_batch_postgres import grant

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from uuid import UUID

    from dishka import AsyncContainer
    from sqlalchemy.engine import Connection, ExecutionContext

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ANCHOR = "ScalingAnchor"
TARGET = "ScalingTarget"
FIELDS = tuple(f"targets{index}" for index in range(10))
SAMPLES = 3
_MEASURED_PROBE: ContextVar[object | None] = ContextVar(
    "relation_sql_probe", default=None
)
PREVIEW_LIMIT = 50
MAX_LONG_LABEL_RESPONSE_BYTES = 4_000_000
CASES = (
    (1, 1, 10),
    (1, 1, 100),
    (1, 1, 1000),
    (10, 1, 100),
    (50, 1, 100),
    (6, 2, 100),
    (6, 10, 100),
    (50, 1, 1000),
    (6, 10, 1000),
)


def documents() -> list[dict[str, object]]:
    return [
        {
            "formatVersion": 2,
            "key": ANCHOR,
            "titleField": "name",
            "access": {"ownerField": "owner"},
            "fields": {
                "name": {"type": "short_text", "required": True},
                "owner": {"type": "relation"},
                **{key: {"type": "relation_many"} for key in FIELDS},
            },
            "relations": {
                "owner": {
                    "kind": "many_to_one",
                    "sourceField": "owner",
                    "target": "User",
                },
                **{
                    key: {"kind": "many_to_many", "sourceField": key, "target": TARGET}
                    for key in FIELDS
                },
            },
        },
        {
            "formatVersion": 2,
            "key": TARGET,
            "titleField": "name",
            "access": {"ownerField": "owner"},
            "fields": {
                "name": {"type": "short_text", "required": True},
                "secret": {"type": "short_text"},
                "owner": {"type": "relation"},
            },
            "relations": {
                "owner": {
                    "kind": "many_to_one",
                    "sourceField": "owner",
                    "target": "User",
                }
            },
        },
    ]


@dataclass(frozen=True)
class Fixture:
    anchors: tuple[UUID, ...]
    targets: tuple[UUID, ...]


async def seed(  # noqa: PLR0913 - explicit scaling axes and ownership fixture
    harness: IdentityHarness,
    anchor_count: int,
    field_count: int,
    target_count: int,
    *,
    owner: UUID,
    foreign_owner: UUID | None = None,
) -> Fixture:
    await apply_test_definitions(harness, documents())
    registry = await harness.container.get(Registry)
    anchors = tuple(uuid4() for _ in range(anchor_count))
    targets = tuple(uuid4() for _ in range(target_count))
    now = datetime.now(UTC)
    async with harness.database.engine.begin() as connection:
        graph = RelationGraph(await registry.all(connection))
        for key, identities in ((ANCHOR, anchors), (TARGET, targets)):
            definition = graph.definition(key)
            await connection.execute(
                identity_table.insert(),
                [
                    {
                        "id": identity,
                        "object_id": definition.id,
                        "version": 1,
                        "created_at": now + timedelta(microseconds=index),
                        "updated_at": now + timedelta(microseconds=index),
                    }
                    for index, identity in enumerate(identities)
                ],
            )
            await connection.execute(
                record_table(definition).insert(),
                [
                    {
                        "record_id": identity,
                        "name": f"{key} {index:04}",
                        **({"secret": "Not visible"} if key == TARGET else {}),
                    }
                    for index, identity in enumerate(identities)
                ],
            )
            await connection.execute(
                relation_table(graph.get(key, "owner")).insert(),
                [
                    {
                        "source_id": identity,
                        "target_id": foreign_owner
                        if foreign_owner and index % 2
                        else owner,
                    }
                    for index, identity in enumerate(identities)
                ],
            )
        for key in FIELDS[:field_count]:
            await connection.execute(
                relation_table(graph.get(ANCHOR, key)).insert(),
                [
                    {"source_id": anchor, "target_id": target}
                    for anchor in anchors
                    for target in targets
                ],
            )
    return Fixture(anchors, targets)


@dataclass
class SqlProbe:
    signatures: Counter[str] = field(default_factory=Counter[str])
    starts: dict[int, float] = field(default_factory=dict[int, float])
    milliseconds: float = 0
    ranked: int = 0
    locks: int = 0
    ranked_reads: list[tuple[str, dict[str, object]]] = field(
        default_factory=lambda: list[tuple[str, dict[str, object]]]()
    )

    def before(
        self,
        _connection: Connection,
        _cursor: object,
        statement: str,
        parameters: object,
        context: ExecutionContext,
        _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
    ) -> None:
        # Lifespan runtime-admission probes share the engine but are not HTTP
        # work. Context propagates to request child tasks, not background owners.
        if _MEASURED_PROBE.get() is not self:
            return
        normalized = re.sub(r"[a-f0-9]{10,32}", "IDENTITY", " ".join(statement.split()))
        self.signatures[hashlib.sha256(normalized.encode()).hexdigest()[:12]] += 1
        self.starts[id(context)] = perf_counter()
        self.ranked += int("row_number() OVER" in statement)
        if "row_number() OVER" in statement:
            assert isinstance(parameters, dict)
            self.ranked_reads.append(
                (statement, dict(cast("dict[str, object]", parameters)))
            )
        self.locks += int("FOR UPDATE" in statement)

    def after(
        self,
        _connection: Connection,
        _cursor: object,
        _statement: str,
        _parameters: object,
        context: ExecutionContext,
        _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
    ) -> None:
        started = self.starts.pop(id(context), None)
        if started is not None:
            self.milliseconds += (perf_counter() - started) * 1000

    async def measure[T](
        self, database: Database, operation: Callable[[], Awaitable[T]]
    ) -> tuple[T, dict[str, object]]:
        engine = database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", self.before)
        event.listen(engine, "after_cursor_execute", self.after)
        started = perf_counter()
        token = _MEASURED_PROBE.set(self)
        try:
            result = await operation()
        finally:
            _MEASURED_PROBE.reset(token)
            event.remove(engine, "before_cursor_execute", self.before)
            event.remove(engine, "after_cursor_execute", self.after)
        return result, {
            "wallMs": round((perf_counter() - started) * 1000, 3),
            "sqlCount": self.signatures.total(),
            "sqlElapsedMs": round(self.milliseconds, 3),
            "rankedQueries": self.ranked,
            "writeLocks": self.locks,
            "signatures": dict(self.signatures.most_common()),
        }

    async def plans(self, database: Database) -> list[object]:
        result: list[object] = []
        async with database.engine.connect() as connection:
            for statement, parameters in self.ranked_reads:
                rows = await connection.exec_driver_sql(
                    "EXPLAIN (ANALYZE, BUFFERS, TIMING FALSE, FORMAT JSON) "
                    + statement,
                    parameters,
                )
                result.append(rows.scalar_one())
        return result


def response_payload(response: httpx.Response) -> dict[str, object]:
    assert response.is_success, response.text
    return cast("dict[str, object]", response.json())


def assert_hydrated(
    root: dict[str, object],
    field_count: int,
    target_count: int,
    *,
    limit: int,
) -> None:
    previews = cast("dict[str, dict[str, object]]", root["relationPreviews"])
    assert set(previews) == set(FIELDS[:field_count])
    for page in previews.values():
        assert page["total"] == target_count
        assert page["complete"] is (target_count <= limit)
        items = cast("list[dict[str, object]]", page["items"])
        assert len(items) == min(target_count, limit)
        assert [item["referenceLabel"] for item in items] == [
            f"{TARGET} {index:04}" for index in range(min(target_count, limit))
        ]
        assert all(item["values"] == {} for item in items)
        assert all("relationPreviews" not in item for item in items)


def assert_response(
    name: str,
    payload: dict[str, object],
    anchor_count: int,
    field_count: int,
    target_count: int,
) -> None:
    if name == "grouped":
        assert len(payload) == anchor_count
        for page in payload.values():
            selected = cast("dict[str, object]", page)
            assert selected["total"] == target_count
            assert len(cast("list[object]", selected["items"])) == min(
                target_count, PREVIEW_LIMIT
            )
    elif name == "table":
        rows = cast("list[dict[str, object]]", payload["items"])
        assert len(rows) == anchor_count
        for row in rows:
            assert_hydrated(row, field_count, target_count, limit=2)
    else:
        assert_hydrated(payload, field_count, target_count, limit=PREVIEW_LIMIT)


@pytest.mark.parametrize(("anchor_count", "field_count", "target_count"), CASES)
def test_grouped_and_hydrated_growth(
    anchor_count: int,
    field_count: int,
    target_count: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(
            harness, anchor_count, field_count, target_count, owner=admin.id
        )
        await harness.install_runtime()
        app = create_app(harness.settings)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            ) as client,
        ):
            csrf, _ = await login_client(client)
            client.headers["X-CSRF-Token"] = csrf
            container = cast("AsyncContainer", app.state.dishka_container)
            database = await container.get(Database)
            fields = list(FIELDS[:field_count])
            addresses = [
                {"objectKey": ANCHOR, "recordId": str(identity)}
                for identity in fixture.anchors
            ]

            async def grouped() -> httpx.Response:
                return await client.post(
                    f"/api/relations/{ANCHOR}/{FIELDS[0]}/previews",
                    json={
                        "anchors": addresses,
                        "direction": "forward",
                        "relatedObject": TARGET,
                    },
                )

            async def table() -> httpx.Response:
                return await client.post(
                    f"/api/views/{ANCHOR}/table/query",
                    json={
                        "limit": 50,
                        "hydrateRelations": {"fields": fields, "limit": 2},
                    },
                )

            async def detail() -> httpx.Response:
                return await client.get(
                    f"/api/records/{ANCHOR}/{fixture.anchors[0]}",
                    params={
                        "hydrateRelations": json.dumps({"fields": fields, "limit": 50}),
                        "observe": "false",
                    },
                )

            for name, operation in (
                ("grouped", grouped),
                ("table", table),
                ("detail", detail),
            ):
                samples: list[dict[str, object]] = []
                for _ in range(SAMPLES):
                    response, sample = await SqlProbe().measure(database, operation)
                    payload = response_payload(response)
                    assert_response(
                        name, payload, anchor_count, field_count, target_count
                    )
                    assert sample["rankedQueries"] == (
                        1 if name == "grouped" else field_count
                    )
                    assert sample["writeLocks"] == 0
                    sample["responseBytes"] = len(response.content)
                    samples.append(sample)
                assert len({sample["sqlCount"] for sample in samples}) == 1
                print(  # noqa: T201 - sanitized scaling evidence
                    json.dumps(
                        {
                            "case": "db13",
                            "path": name,
                            "anchors": anchor_count,
                            "fields": field_count,
                            "collection": target_count,
                            "httpRequests": 1,
                            "cacheConsumers": "off",
                            "samples": samples,
                            "medianWallMs": median(
                                cast("float", sample["wallMs"]) for sample in samples
                            ),
                        }
                    )
                )

    run_identity_scenario(scenario, timeout=60)


@pytest.mark.parametrize("target_count", [10, 100, 1000])
def test_shared_targets_long_labels_exact_totals_and_read_plans(
    target_count: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        anchors = 50
        fixture = await seed(harness, anchors, 1, target_count, owner=admin.id)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            target = await registry.get(connection, TARGET)
            table = record_table(target)
            await connection.execute(update(table).values(name="Д" * 200))
        await harness.install_runtime()
        app = create_app(harness.settings)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            ) as client,
        ):
            csrf, _ = await login_client(client)
            client.headers["X-CSRF-Token"] = csrf
            container = cast("AsyncContainer", app.state.dishka_container)
            database = await container.get(Database)

            async def grouped() -> httpx.Response:
                return await client.post(
                    f"/api/relations/{ANCHOR}/{FIELDS[0]}/previews",
                    json={
                        "anchors": [
                            {"objectKey": ANCHOR, "recordId": str(identity)}
                            for identity in fixture.anchors
                        ],
                        "direction": "forward",
                        "relatedObject": TARGET,
                    },
                )

            probe = SqlProbe()
            response, sample = await probe.measure(database, grouped)
            payload = response_payload(response)
            for value in payload.values():
                page = cast("dict[str, object]", value)
                assert page["total"] == target_count
                assert len(cast("list[object]", page["items"])) == min(
                    target_count, PREVIEW_LIMIT
                )
            assert sample["rankedQueries"] == 1
            assert len(response.content) < MAX_LONG_LABEL_RESPONSE_BYTES
            print(  # noqa: T201 - local ASGI/PG fixture, not a browser benchmark
                json.dumps(
                    {
                        "case": "shared_long_labels",
                        "anchors": anchors,
                        "targets": target_count,
                        "logicalEdges": anchors * target_count,
                        "labelUtf8Bytes": len(("Д" * 200).encode()),
                        "returnedDTOs": anchors * min(target_count, PREVIEW_LIMIT),
                        "responseBytes": len(response.content),
                        "sample": sample,
                        "plans": await probe.plans(database),
                        "scope": "In-process ASGI; no Redis/browser/network/WSS",
                        "planSemantics": "Separate warm EXPLAIN replay",
                    }
                )
            )

    run_identity_scenario(scenario, timeout=60)


def test_large_collection_preserves_row_and_field_acl() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        member = await (await harness.container.get(UserAdministration)).create(
            admin.id,
            email="scale@example.com",
            display_name="Reader",
            password=password_value(),
        )
        fixture = await seed(
            harness, 2, 1, 1000, owner=member.id, foreign_owner=admin.id
        )
        role = await grant(
            harness,
            admin.id,
            member.id,
            (
                Permission(ANCHOR, "read", "own"),
                Permission(TARGET, "read", "own"),
                Permission(TARGET, "read", "denied", "secret"),
            ),
        )
        writer = await harness.container.get(RecordWriter)
        await writer.archive(TARGET, fixture.targets[-1], 1)
        await harness.install_runtime()
        app = create_app(harness.settings)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            ) as client,
        ):
            csrf, _ = await login_client(client, "scale@example.com")
            client.headers["X-CSRF-Token"] = csrf
            body: dict[str, object] = {
                "anchors": [{"objectKey": ANCHOR, "recordId": str(fixture.anchors[0])}],
                "direction": "forward",
                "relatedObject": TARGET,
            }
            url = f"/api/relations/{ANCHOR}/{FIELDS[0]}/previews"
            payload = response_payload(await client.post(url, json=body))
            page = cast("dict[str, object]", payload[str(fixture.anchors[0])])
            assert page["total"] == len(fixture.targets) - 1
            items = cast("list[dict[str, object]]", page["items"])
            assert len(items) == PREVIEW_LIMIT
            for index, item in enumerate(items):
                assert item["referenceReadable"] is (index % 2 == 0)
                assert "secret" not in cast("dict[str, object]", item["values"])
                if index % 2:
                    assert item["values"] == {}
                    assert item["referenceLabel"] == f"{TARGET} {index:04}"
            body["anchors"] = [
                {"objectKey": ANCHOR, "recordId": str(identity)}
                for identity in fixture.anchors
            ]
            assert (
                await client.post(url, json=body)
            ).status_code == HTTPStatus.NOT_FOUND
            own_table = response_payload(
                await client.post(
                    f"/api/views/{ANCHOR}/table/query",
                    json={
                        "hydrateRelations": {"fields": [FIELDS[0]], "limit": 2},
                    },
                )
            )
            assert own_table["total"] == 1
            rows = cast("list[dict[str, object]]", own_table["items"])
            assert len(rows) == 1
            previews = cast("dict[str, dict[str, object]]", rows[0]["relationPreviews"])
            assert previews[FIELDS[0]]["total"] == len(fixture.targets) - 1
            assert previews[FIELDS[0]]["complete"] is False
            uow = await harness.container.get(IUnitOfWork)
            repository = await harness.container.get(IAccessRepository)
            revision = await uow.execute(repository.revision, read=True)
            await (await harness.container.get(RolePolicies)).replace(
                admin.id,
                role,
                revision,
                (
                    Permission("$admin.crm", "read", "all"),
                    Permission(ANCHOR, "read", "own"),
                    Permission(TARGET, "read", "own"),
                    Permission(ANCHOR, "read", "denied", FIELDS[0]),
                ),
            )
            body["anchors"] = [
                {"objectKey": ANCHOR, "recordId": str(fixture.anchors[0])}
            ]
            assert (
                await client.post(url, json=body)
            ).status_code == HTTPStatus.FORBIDDEN
            denied = response_payload(
                await client.get(
                    f"/api/records/{ANCHOR}/{fixture.anchors[0]}",
                    params={
                        "hydrateRelations": json.dumps({"fields": [FIELDS[0]]}),
                    },
                )
            )
            assert denied["relationPreviews"] == {FIELDS[0]: None}
            revision = await uow.execute(repository.revision, read=True)
            await (await harness.container.get(AccessBindings)).set(
                admin.id,
                BindingChange("user_role", member.id, role, revision, enabled=False),
            )
            assert (
                await client.post(url, json=body)
            ).status_code == HTTPStatus.FORBIDDEN

    run_identity_scenario(scenario)
