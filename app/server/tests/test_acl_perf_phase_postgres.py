"""Supplemental broad-ACL phase/GC evidence; not a replacement of the baseline."""

from __future__ import annotations

import gc
import json
from contextlib import nullcontext
from dataclasses import dataclass, field
from functools import wraps
from time import perf_counter, process_time
from typing import TYPE_CHECKING, Protocol, cast

import pytest

from mp_crm.core.access import authorization as authorization_module
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.models import PolicyState, RecordQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.execution.profiling import request_profile
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_acl_perf_baseline_postgres import (
    ANCHOR,
    ROW_COUNT,
    TARGET,
    actor,
    allowed_fields,
    documents,
)
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_relation_previews_batch_postgres import seed_edges

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from uuid import UUID

    from mp_crm.core.access.access_plan import EffectiveAccessPlan
    from mp_crm.core.access.operation_state import AccessOperationState
    from mp_crm.core.auth.models import AuthenticatedSession, SessionGrant
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


class PreparedOperation(Protocol):
    def __call__(  # noqa: PLR0913 - verified private preparation signature.
        self,
        service: RecordAuthorization,
        state: AccessOperationState,
        actor_id: UUID,
        policy: PolicyState,
        *,
        administrator: bool,
        granted_key: str | None,
    ) -> Awaitable[EffectiveAccessPlan]: ...


@dataclass
class Phases:
    entries: list[dict[str, object]] = field(default_factory=list[dict[str, object]])

    def record(self, name: str, wall: float, cpu: float) -> None:
        self.entries.append(
            {
                "name": name,
                "wallMs": (perf_counter() - wall) * 1000,
                "cpuMs": (process_time() - cpu) * 1000,
            }
        )

    def sync[**P, R](self, name: str, operation: Callable[P, R]) -> Callable[P, R]:
        @wraps(operation)
        def execute(*args: P.args, **kwargs: P.kwargs) -> R:
            wall, cpu = perf_counter(), process_time()
            try:
                return operation(*args, **kwargs)
            finally:
                self.record(name, wall, cpu)

        return execute

    def asynchronous[**P, R](
        self, name: str, operation: Callable[P, Awaitable[R]]
    ) -> Callable[P, Awaitable[R]]:
        @wraps(operation)
        async def execute(*args: P.args, **kwargs: P.kwargs) -> R:
            wall, cpu = perf_counter(), process_time()
            try:
                return await operation(*args, **kwargs)
            finally:
                self.record(name, wall, cpu)

        return execute

    def install(self, patch: pytest.MonkeyPatch) -> None:
        prepared_name = "_prepared_plan"
        prepared = cast(
            "PreparedOperation", getattr(RecordAuthorization, prepared_name)
        )
        patch.setattr(
            RecordAuthorization,
            prepared_name,
            self.asynchronous("prepared_inclusive", prepared),
        )
        patch.setattr(
            authorization_module,
            "merge_effective_acl",
            self.sync("merge_effective_acl", authorization_module.merge_effective_acl),
        )
        patch.setattr(
            authorization_module,
            "compile_access_plan",
            self.sync("compile_access_plan", authorization_module.compile_access_plan),
        )


@dataclass
class Collections:
    pending: dict[int, tuple[float, float]] = field(
        default_factory=dict[int, tuple[float, float]]
    )
    entries: list[dict[str, object]] = field(default_factory=list[dict[str, object]])

    def callback(self, phase: str, info: dict[str, int]) -> None:
        generation = info["generation"]
        if phase == "start":
            self.pending[generation] = (perf_counter(), process_time())
        else:
            wall, cpu = self.pending.pop(generation)
            self.entries.append(
                {
                    **info,
                    "wallMs": (perf_counter() - wall) * 1000,
                    "cpuMs": (process_time() - cpu) * 1000,
                }
            )


async def seed(harness: IdentityHarness) -> SessionGrant:
    admin = await harness.bootstrap()
    await apply_test_definitions(harness, documents())
    _, email = await actor(harness, admin, "nearly_full_97")
    writer = await harness.container.get(RecordWriter)
    rows = [
        await writer.create(ANCHOR, {"name": f"Anchor {index}"})
        for index in range(ROW_COUNT)
    ]
    target = await writer.create(TARGET, {"name": "Target"})
    await seed_edges(
        harness,
        ANCHOR,
        "targets",
        tuple(
            (RecordReference(ANCHOR, row.id), RecordReference(TARGET, target.id))
            for row in rows
        ),
    )
    return await (await harness.container.get(LoginService)).login(
        email, password_value(), "phase"
    )


def test_broad_acl_phase_diagnostics(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        grant = await seed(harness)
        sessions = await harness.container.get(SessionAccess)
        queries = await harness.container.get(AuthorizedRecordQueries)
        phases = Phases()
        expected = len(allowed_fields("nearly_full_97", ANCHOR) - {"targets"})

        async def page(context: AuthenticatedSession) -> None:
            result = await queries.page(context.user.id, ANCHOR, RecordQuery())
            assert len(result.items) == ROW_COUNT
            assert all(len(row.values) == expected for row in result.items)

        reports: list[dict[str, object]] = []
        with monkeypatch.context() as scoped:
            phases.install(scoped)
            for mode in ("unprofiled", "profiled", "unprofiled", "gc_before"):
                if mode == "gc_before":
                    gc.collect()
                phases.entries.clear()
                collections = Collections()
                gc.callbacks.append(collections.callback)
                wall, cpu = perf_counter(), process_time()
                try:
                    with request_profile() if mode == "profiled" else nullcontext():
                        await sessions.execute(grant.token, page, read=True)
                finally:
                    gc.callbacks.remove(collections.callback)
                reports.append(
                    {
                        "mode": mode,
                        "wallMs": (perf_counter() - wall) * 1000,
                        "processCpuMs": (process_time() - cpu) * 1000,
                        "phasesInclusive": list(phases.entries),
                        "gc": collections.entries,
                    }
                )
        print(  # noqa: T201 - sanitized phase evidence only.
            json.dumps({"profile": "nearly_full_97", "diagnosticRuns": reports})
        )

    run_identity_scenario(scenario)
