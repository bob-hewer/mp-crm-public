"""Full controlled table/card HTTP workload, with identical legacy/hydrated inputs.

This ASGI replay includes shell, source/target metadata, layouts, records and all
visible relation reads. It excludes browser/proxy/network costs and WSS initial
reconciliation. Each HTTP request owns its transaction. Timings are inclusive;
SQL intervals include driver/event-loop resumption, not pure PostgreSQL CPU.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections import Counter
from dataclasses import dataclass, field
from time import perf_counter, process_time
from typing import TYPE_CHECKING, Literal, cast

import httpx
import pytest
from sqlalchemy import event, text

from mp_crm.bootstrap import create_app
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.database import Database
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_auth_postgres import login_client
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_relation_descriptor_loading_postgres import (
    ANCHOR,
    DESCRIPTORS,
    PROFILE_LOGGER,
    ROWS,
    TARGET,
    SqlOverlap,
    aggregate,
    documents,
    install_auth_observers,
    seed_shell_resources,
    summaries,
)
from tests.test_relation_previews_batch_postgres import seed_edges

if TYPE_CHECKING:
    from dishka import AsyncContainer

    from tests.test_identity_postgres import IdentityHarness

type AccessProfile = Literal["broad97", "narrow4"]
type Transport = Literal["legacy", "hydrated"]
pytestmark = pytest.mark.integration
TARGET_FIELDS = ("name", *(f"field{index}" for index in range(1, 99)), "calculated")


def workload_documents() -> list[dict[str, object]]:
    definitions = documents()
    fields = cast("dict[str, object]", definitions[1]["fields"])
    fields.update({f"field{index}": {"type": "short_text"} for index in range(1, 99)})
    return definitions


def allowed_target_fields(profile: AccessProfile) -> set[str]:
    if profile == "broad97":
        return set(TARGET_FIELDS) - {"field96", "field97", "field98"}
    return {"name", "field1", "field2", "calculated"}


async def workload_actor(harness: IdentityHarness, profile: AccessProfile) -> str:
    admin = await harness.bootstrap()
    email = f"{profile}@example.com"
    member = await (await harness.container.get(UserAdministration)).create(
        admin.id, email=email, display_name=profile, password=password_value()
    )
    role = await (await harness.container.get(AccessCatalogue)).create(
        admin.id, "Role", {"name": profile}
    )
    permissions = [
        Permission(key, action, "all")
        for key in (ANCHOR, TARGET)
        for action in ("read", "update", "relate")
    ]
    permissions.extend(
        Permission(TARGET, action, "denied", key)
        for key in TARGET_FIELDS
        if key not in allowed_target_fields(profile)
        for action in ("read", "update")
    )
    uow = await harness.container.get(IUnitOfWork)
    repository = await harness.container.get(IAccessRepository)
    revision = await uow.execute(repository.revision, read=True)
    await (await harness.container.get(RolePolicies)).replace(
        admin.id,
        role.id,
        revision,
        (*permissions, Permission("$admin.crm", "read", "all")),
    )
    revision = await uow.execute(repository.revision, read=True)
    await (await harness.container.get(AccessBindings)).set(
        admin.id, BindingChange("user_role", member.id, role.id, revision, enabled=True)
    )
    return email


@dataclass
class HttpWorkload:
    client: httpx.AsyncClient
    database: Database
    caplog: pytest.LogCaptureFixture
    mode: Transport
    profile: AccessProfile
    descriptors: tuple[str, ...]
    anchors: list[dict[str, str]]
    concurrency: int
    timeline: list[dict[str, object]] = field(default_factory=list[dict[str, object]])
    overlap: SqlOverlap = field(default_factory=SqlOverlap)
    started: float = field(default_factory=perf_counter)
    active: int = 0
    maximum: int = 0

    async def request(
        self,
        label: str,
        method: str,
        path: str,
        *,
        json: dict[str, object] | None = None,
        params: dict[str, str] | None = None,
    ) -> dict[str, object]:
        start = (perf_counter() - self.started) * 1000
        self.active += 1
        self.maximum = max(self.maximum, self.active)
        try:
            response = await self.client.request(method, path, json=json, params=params)
            assert response.is_success, response.text
            payload = cast("dict[str, object]", response.json())
        finally:
            self.active -= 1
        self.timeline.append(
            {
                "label": label,
                "startMs": round(start, 3),
                "endMs": round((perf_counter() - self.started) * 1000, 3),
                "responseBytes": len(response.content),
                "correlation": response.headers["x-request-id"],
            }
        )
        return payload

    async def relations(self, *, card: bool) -> None:
        semaphore = asyncio.Semaphore(self.concurrency)

        async def read(key: str) -> None:
            async with semaphore:
                body: dict[str, object] = {
                    "direction": "forward",
                    "relatedObject": TARGET,
                }
                kind = "card-query" if card else "table-preview"
                if card:
                    body |= {"anchor": self.anchors[0], "query": {"limit": 50}}
                    suffix = "query"
                else:
                    body |= {"anchors": self.anchors}
                    suffix = "previews"
                result = await self.request(
                    f"{kind}:{key}",
                    "POST",
                    f"/api/relations/{ANCHOR}/{key}/{suffix}",
                    json=body,
                )
                pages = [result] if card else list(result.values())
                assert len(pages) == (1 if card else ROWS)
                for value in pages:
                    page = cast("dict[str, object]", value)
                    assert page["total"] == 1
                    items = cast("list[dict[str, object]]", page["items"])
                    assert len(items) == 1
                    target = cast("dict[str, object]", items[0]["values"])
                    assert target["name"] == "Target"
                    assert target["calculated"] == 1
                    assert not (
                        set(target) & set(TARGET_FIELDS)
                    ) - allowed_target_fields(self.profile)

        await asyncio.gather(*(read(key) for key in self.descriptors))

    def assert_hydrated(self, record: dict[str, object]) -> None:
        previews = cast("dict[str, dict[str, object]]", record["relationPreviews"])
        assert set(previews) == set(self.descriptors)
        for page in previews.values():
            assert page["total"] == 1
            assert page["complete"] is True
            assert page["atVersion"] == record["version"]
            assert isinstance(page["policyRevision"], int)
            assert page["modelRevision"] == record["modelRevision"]
            assert TARGET in cast("list[str]", page["dependencies"])
            items = cast("list[dict[str, object]]", page["items"])
            assert len(items) == 1
            assert "relationPreviews" not in items[0]
            assert items[0]["referenceLabel"] == "Target"
            assert items[0]["referenceReadable"] is True
            presentation = cast("dict[str, object]", items[0]["referencePresentation"])
            assert presentation["open"] == "record"
            values = cast("dict[str, object]", items[0]["values"])
            assert set(values) <= {"recordImage"}

    async def run(self, regime: str) -> dict[str, object]:
        engine = self.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", self.overlap.before)
        event.listen(engine, "after_cursor_execute", self.overlap.after)
        self.caplog.clear()
        self.started = perf_counter()
        cpu = process_time()
        try:
            await self.shell()
            table_body: dict[str, object] = {"limit": 50, "sortField": "name"}
            if self.mode == "hydrated":
                table_body["hydrateRelations"] = {
                    "fields": self.descriptors,
                    "limit": 2,
                }
            _, table = await asyncio.gather(
                self.request(
                    "source-metadata", "GET", f"/api/metadata/objects/{ANCHOR}"
                ),
                self.request(
                    "table", "POST", f"/api/views/{ANCHOR}/table/query", json=table_body
                ),
            )
            rows = cast("list[dict[str, object]]", table["items"])
            assert len(rows) == ROWS
            if self.mode == "legacy":
                assert all("relationPreviews" not in row for row in rows)
                await self.request(
                    "target-metadata", "GET", f"/api/metadata/objects/{TARGET}"
                )
                await self.relations(card=False)
            else:
                for row in rows:
                    self.assert_hydrated(row)
            card_path = f"/api/records/{ANCHOR}/{self.anchors[0]['recordId']}"
            params = (
                {
                    "hydrateRelations": json.dumps(
                        {"fields": self.descriptors, "limit": 50}
                    )
                }
                if self.mode == "hydrated"
                else {}
            )
            _, card, _ = await asyncio.gather(
                self.request("card-layout", "GET", f"/api/layouts/{ANCHOR}/detail"),
                self.request("card", "GET", card_path, params=params),
                self.request("authors", "GET", f"{card_path}/authors"),
            )
            if self.mode == "legacy":
                assert "relationPreviews" not in card
                await self.relations(card=True)
            else:
                self.assert_hydrated(card)
        finally:
            event.remove(engine, "before_cursor_execute", self.overlap.before)
            event.remove(engine, "after_cursor_execute", self.overlap.after)
        requests = summaries(self.caplog.records)
        by_correlation = {item["correlationId"]: item for item in requests}
        assert len(requests) == len(self.timeline)
        for item in self.timeline:
            item["request"] = {
                key: value
                for key, value in by_correlation[item.pop("correlation")].items()
                if key != "correlationId"
            }
        assert not self.overlap.active
        # The session endpoint may perform another guarded read operation. This
        # count measures transaction connection wrappers, not HTTP envelopes.
        assert len(self.overlap.connections) >= len(requests)
        return {
            "regime": regime,
            "transport": self.mode,
            "profile": self.profile,
            "descriptors": len(self.descriptors),
            "totalWallMs": round((perf_counter() - self.started) * 1000, 3),
            "processCpuMs": round((process_time() - cpu) * 1000, 3),
            "httpCount": len(requests),
            "requestKinds": dict(
                Counter(str(row["label"]).split(":")[0] for row in self.timeline)
            ),
            "maxHttpInFlight": self.maximum,
            "maxSqlInFlight": self.overlap.maximum,
            "distinctTransactionConnections": len(self.overlap.connections),
            "distinctDbapiConnections": len(self.overlap.physical_connections),
            **aggregate(requests),
            "timeline": self.timeline,
        }

    async def shell(self) -> None:
        await self.request("session", "GET", "/api/auth/session")
        await asyncio.gather(
            self.request("preferences", "GET", "/api/ui/preferences"),
            self.request("translations", "GET", "/api/ui/translations/ru"),
            self.request("navigation", "GET", "/api/ui/navigation"),
            self.request(
                "record-actions",
                "GET",
                "/api/workflow-actions",
                params={"object_key": ANCHOR, "surface": "list"},
            ),
        )


def run_workload(
    count: int,
    profile: AccessProfile,
    mode: Transport,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(harness, workload_documents())
        await seed_shell_resources(harness)
        email = await workload_actor(harness, profile)
        writer = await harness.container.get(RecordWriter)
        anchors = [
            await writer.create(ANCHOR, {"name": f"Anchor {index}"})
            for index in range(ROWS)
        ]
        target = await writer.create(TARGET, {"name": "Target", "field1": "Visible"})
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
            references = [
                {"objectKey": ANCHOR, "recordId": str(row.id)} for row in anchors
            ]
            with monkeypatch.context() as scoped:
                install_auth_observers(scoped)
                samples = [
                    await HttpWorkload(
                        client,
                        database,
                        caplog,
                        mode,
                        profile,
                        DESCRIPTORS[:count],
                        references,
                        concurrency,
                    ).run(regime)
                    for concurrency, regime in (
                        (count, "first"),
                        (count, "warm"),
                        (2, "bounded2"),
                    )
                ]
            print(  # noqa: T201 - explicit sanitized baseline artifact.
                json.dumps(
                    {
                        "transport": (
                            "in-process ASGI; excludes browser/network/proxy/WSS"
                        ),
                        "cacheConsumers": "off",
                        "rows": ROWS,
                        "targetFields": len(TARGET_FIELDS),
                        "configuredDescriptors": len(DESCRIPTORS),
                        "poolSize": settings.database_pool_size,
                        "maxOverflow": settings.database_max_overflow,
                        "sectionTimings": (
                            "inclusive; SQL may include event-loop resumption"
                        ),
                        "samples": samples,
                    }
                )
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("count", [2, 10])
@pytest.mark.parametrize("profile", ["broad97", "narrow4"])
def test_legacy_table_card_workload(
    count: int,
    profile: AccessProfile,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    run_workload(count, profile, "legacy", caplog, monkeypatch)


@pytest.mark.parametrize("count", [2, 10])
@pytest.mark.parametrize("profile", ["broad97", "narrow4"])
def test_hydrated_table_card_workload(
    count: int,
    profile: AccessProfile,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    run_workload(count, profile, "hydrated", caplog, monkeypatch)
