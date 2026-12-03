"""Comparable ACL workloads; parameters, account IDs and SQL text never emitted.

Observer CPU is inclusive and includes observer overhead. cleanWallMs and
cleanProcessCpuMs repeat the same operation without method/SQL observers.
This is a native authenticated workload, not a browser page readiness trace.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import dataclass, field
from functools import partial, wraps
from hashlib import sha256
from time import perf_counter, process_time
from typing import TYPE_CHECKING, Literal, cast
from uuid import uuid4

import pytest
from sqlalchemy import event

from mp_crm.api.field_editing_live import FieldEditingLive
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission, RecordQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_request import RelationAddress
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.profiling import request_profile
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.access.repository import AccessRepository
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_loading_sql_baseline_postgres import SqlSample, watched_size
from tests.test_relation_previews_batch_postgres import seed_edges

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from uuid import UUID

    from mp_crm.core.access.models import BindingKind
    from mp_crm.core.auth.models import AuthenticatedSession
    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

type Profile = Literal["nearly_full_97", "limited_4"]
ANCHOR = "AclPerfAnchor"
TARGET = "AclPerfTarget"
ROW_COUNT = 50
DOMAIN_SIZE = 100
ANCHOR_FIELDS = ("name", *(f"field{index}" for index in range(1, 99)), "targets")
TARGET_FIELDS = ("name", *(f"field{index}" for index in range(1, 100)))
WSS_FIELDS = (
    "name",
    "field1",
    "field2",
    "targets",
    *(f"field{index}" for index in range(3, 49)),
)
pytestmark = pytest.mark.integration


@dataclass
class AclObservation:
    calls: Counter[str] = field(default_factory=Counter[str])
    cpu_ms: dict[str, float] = field(default_factory=dict[str, float])

    def sync[**P, R](self, name: str, operation: Callable[P, R]) -> Callable[P, R]:
        @wraps(operation)
        def wrapped(*args: P.args, **kwargs: P.kwargs) -> R:
            self.calls[name] += 1
            started = process_time()
            try:
                return operation(*args, **kwargs)
            finally:
                self.cpu_ms[name] = (
                    self.cpu_ms.get(name, 0) + (process_time() - started) * 1000
                )

        return wrapped

    def asynchronous[**P, R](
        self, name: str, operation: Callable[P, Awaitable[R]]
    ) -> Callable[P, Awaitable[R]]:
        @wraps(operation)
        async def wrapped(*args: P.args, **kwargs: P.kwargs) -> R:
            self.calls[name] += 1
            started = process_time()
            try:
                return await operation(*args, **kwargs)
            finally:
                self.cpu_ms[name] = (
                    self.cpu_ms.get(name, 0) + (process_time() - started) * 1000
                )

        return wrapped

    def install(self, patch: pytest.MonkeyPatch) -> None:
        patch.setattr(
            RecordDecision,
            "field_readable",
            self.sync("field_readable", RecordDecision.field_readable),
        )
        patch.setattr(
            RecordDecision,
            "field_writable",
            self.sync("field_writable", RecordDecision.field_writable),
        )
        patch.setattr(
            RecordDecision,
            "field_allowed",
            self.sync("field_allowed", RecordDecision.field_allowed),
        )
        legacy_method = "_matches"
        legacy = getattr(RecordDecision, legacy_method, None)
        if legacy is not None:
            matches = cast(
                "Callable[[RecordDecision, str, str | None], tuple[Permission, ...]]",
                legacy,
            )
            patch.setattr(
                RecordDecision, legacy_method, self.sync("legacy_matches", matches)
            )
        patch.setattr(
            RecordAuthorization,
            "resolve",
            self.asynchronous("resolve", RecordAuthorization.resolve),
        )
        patch.setattr(
            AccessRepository,
            "effective_policy",
            self.asynchronous("effective_policy", AccessRepository.effective_policy),
        )
        patch.setattr(
            AccessRepository,
            "active_groups",
            self.asynchronous("active_groups", AccessRepository.active_groups),
        )


def sql_report(sample: SqlSample) -> dict[str, object]:
    kinds: Counter[str] = Counter()
    projections: dict[str, set[int]] = {ANCHOR: set(), TARGET: set()}
    for statement, count in sample.statements.items():
        selected = statement.split(" FROM ", maxsplit=1)[0]
        for object_key, counts in projections.items():
            fields = set(
                re.findall(
                    rf'"record_{object_key}"\."?((?:name|field[0-9]+|targets))"?',
                    selected,
                )
            )
            if not fields and f'JOIN "record_{object_key}"' in statement:
                # Grouped previews project a ranked subquery through SQLAlchemy's
                # anonymous alias; associate it with the joined typed table.
                fields = set(
                    re.findall(
                        r'anon_[0-9]+\."?((?:name|field[0-9]+|targets))"?', selected
                    )
                )
            if fields:
                counts.add(len(fields))
        if "FROM access_role_permission" in statement:
            kinds["rolePermissionReads"] += count
        elif (
            statement.startswith('SELECT "record_Group".record_id')
            and "access_group_member" in statement
        ):
            kinds["activeGroupReads"] += count
        elif statement.startswith("SELECT mp_access_schema.policy_revision"):
            kinds["policyRevisionReads"] += count
        elif 'JOIN "record_User"' in statement:
            kinds["accountReads"] += count
    return {
        "sqlCount": sample.statements.total(),
        "sqlMs": round(sample.elapsed_ms, 3),
        "aclSqlCount": kinds.total(),
        "aclSqlKinds": dict(kinds),
        "selectedUserFieldCounts": {
            key: sorted(values) for key, values in projections.items() if values
        },
        "sqlSignatures": [
            {"signature": sha256(statement.encode()).hexdigest(), "count": count}
            for statement, count in sample.statements.most_common()
        ],
    }


async def measure[T](
    harness: IdentityHarness,
    patch: pytest.MonkeyPatch,
    name: str,
    execute: Callable[[], Awaitable[T]],
) -> tuple[T, dict[str, object]]:
    sample = SqlSample()
    observation = AclObservation()
    engine = harness.database.engine.sync_engine
    event.listen(engine, "before_cursor_execute", sample.before)
    event.listen(engine, "after_cursor_execute", sample.after)
    started, cpu = perf_counter(), process_time()
    try:
        with patch.context() as scoped, request_profile() as profile:
            observation.install(scoped)
            result = await execute()
            durations = profile.summary()
    finally:
        event.remove(engine, "before_cursor_execute", sample.before)
        event.remove(engine, "after_cursor_execute", sample.after)
    observed_wall = (perf_counter() - started) * 1000
    observed_cpu = (process_time() - cpu) * 1000
    report = {
        "scenario": name,
        **sql_report(sample),
        "observedWallMs": round(observed_wall, 3),
        "observedProcessCpuMs": round(observed_cpu, 3),
        "calls": {
            name: observation.calls[name]
            for name in (
                "resolve",
                "effective_policy",
                "active_groups",
                "field_readable",
                "field_writable",
                "field_allowed",
                "legacy_matches",
            )
        },
        "cpuInclusiveMs": {
            key: round(value, 3) for key, value in observation.cpu_ms.items()
        },
        "aclWallInclusiveMs": durations["aclMs"],
        "metadataWallInclusiveMs": durations["metadataMs"],
        "timingInterpretation": (
            "inclusive; CPU includes observer; ACL SQL includes session account "
            "validation; shared fences not classified; OS process clock may "
            "quantize short CPU phases to zero"
        ),
        "lockWaitMs": None,
        "poolWaitMs": None,
    }
    clean_started, clean_cpu = perf_counter(), process_time()
    await execute()
    report.update(
        {
            "cleanWallMs": round((perf_counter() - clean_started) * 1000, 3),
            "cleanProcessCpuMs": round((process_time() - clean_cpu) * 1000, 3),
        }
    )
    return result, report


def documents() -> list[dict[str, object]]:
    anchor: dict[str, object] = {
        "formatVersion": 2,
        "key": ANCHOR,
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            **{
                key: {"type": "short_text"}
                for key in ANCHOR_FIELDS
                if key not in {"name", "targets"}
            },
            "targets": {"type": "relation_many"},
        },
        "relations": {
            "targets": {
                "kind": "many_to_many",
                "sourceField": "targets",
                "target": TARGET,
            }
        },
    }
    target: dict[str, object] = {
        "formatVersion": 2,
        "key": TARGET,
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            **{key: {"type": "short_text"} for key in TARGET_FIELDS if key != "name"},
        },
    }
    return [anchor, target]


def allowed_fields(profile: Profile, object_key: str) -> set[str]:
    domain = ANCHOR_FIELDS if object_key == ANCHOR else TARGET_FIELDS
    if profile == "nearly_full_97":
        return set(domain) - {"field96", "field97", "field98"}
    return {"name", "field1", "field2", "targets" if object_key == ANCHOR else "field3"}


async def actor(
    harness: IdentityHarness, admin: RecordResult, profile: Profile
) -> tuple[RecordResult, str]:
    email = f"{profile}@example.com"
    member = await (await harness.container.get(UserAdministration)).create(
        admin.id, email=email, display_name=profile, password=password_value()
    )
    catalogue = await harness.container.get(AccessCatalogue)
    roles = [
        await catalogue.create(admin.id, "Role", {"name": f"{profile} {index}"})
        for index in range(2)
    ]
    group = await catalogue.create(admin.id, "Group", {"name": profile})
    permissions: list[Permission] = []
    for object_key, domain in ((ANCHOR, ANCHOR_FIELDS), (TARGET, TARGET_FIELDS)):
        permissions.extend(
            Permission(object_key, action, "all") for action in ("read", "update")
        )
        if object_key == ANCHOR:
            permissions.append(Permission(object_key, "relate", "all"))
        for key in domain:
            if key not in allowed_fields(profile, object_key):
                permissions.extend(
                    Permission(object_key, action, "denied", key)
                    for action in ("read", "update")
                )
    uow = await harness.container.get(IUnitOfWork)
    repository = await harness.container.get(IAccessRepository)
    policies = await harness.container.get(RolePolicies)
    bindings = await harness.container.get(AccessBindings)
    for role in roles:
        revision = await uow.execute(repository.revision, read=True)
        await policies.replace(
            admin.id,
            role.id,
            revision,
            (*permissions, Permission("$admin.crm", "read", "all")),
        )
    assignments: tuple[tuple[BindingKind, UUID, UUID], ...] = (
        ("user_role", member.id, roles[0].id),
        ("group_member", group.id, member.id),
        ("group_role", group.id, roles[1].id),
    )
    for kind, source, target in assignments:
        revision = await uow.execute(repository.revision, read=True)
        await bindings.set(
            admin.id, BindingChange(kind, source, target, revision, enabled=True)
        )
    return member, email


@pytest.mark.parametrize("profile", ["nearly_full_97", "limited_4"])
def test_acl_perf_baseline(profile: Profile, monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, documents())
        member, email = await actor(harness, admin, profile)
        writer = await harness.container.get(RecordWriter)
        anchors = [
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
                for row in anchors
            ),
        )
        grant = await (await harness.container.get(LoginService)).login(
            email, password_value(), "baseline"
        )
        sessions = await harness.container.get(SessionAccess)
        queries = await harness.container.get(AuthorizedRecordQueries)
        relations = await harness.container.get(AuthorizedRelations)
        authorization = await harness.container.get(RecordAuthorization)
        editing = await harness.container.get(FieldEditing)
        reports: list[dict[str, object]] = []

        async def authenticated[T](operation: Callable[[], Awaitable[T]]) -> T:
            async def execute(_context: AuthenticatedSession) -> T:
                return await operation()

            return await sessions.execute(grant.token, execute, read=True)

        page, report = await measure(
            harness,
            monkeypatch,
            "list50",
            partial(
                authenticated, partial(queries.page, member.id, ANCHOR, RecordQuery())
            ),
        )
        assert len(page.items) == ROW_COUNT
        assert all(
            set(row.values) & set(ANCHOR_FIELDS)
            == allowed_fields(profile, ANCHOR) - {"targets"}
            for row in page.items
        )
        reports.append(report)
        record, report = await measure(
            harness,
            monkeypatch,
            "detail",
            partial(
                authenticated, partial(queries.get, member.id, ANCHOR, anchors[0].id)
            ),
        )
        assert set(record.values) & set(ANCHOR_FIELDS) == allowed_fields(
            profile, ANCHOR
        ) - {"targets"}
        reports.append(report)
        addresses = tuple(
            RelationAddress(ANCHOR, "targets", RecordReference(ANCHOR, row.id))
            for row in anchors
        )
        previews, report = await measure(
            harness,
            monkeypatch,
            "preview50",
            partial(
                authenticated, partial(relations.previews, member.id, addresses, TARGET)
            ),
        )
        assert len(previews) == ROW_COUNT
        assert all(
            page.total == 1
            and set(page.items[0].values) & set(TARGET_FIELDS)
            == allowed_fields(profile, TARGET)
            for page in previews.values()
        )
        reports.append(report)

        async def watch() -> dict[str, object]:
            live = FieldEditingLive(editing, sessions, grant.token)
            return await live.receive(
                json.dumps(
                    {
                        "type": "field.watch",
                        "requestId": str(uuid4()),
                        "addresses": [
                            {
                                "objectKey": ANCHOR,
                                "recordId": str(anchors[0].id),
                                "fieldKey": key,
                            }
                            for key in WSS_FIELDS
                        ],
                    }
                )
            )

        watched, report = await measure(
            harness, monkeypatch, "wss_many_fields50", watch
        )
        assert watched_size(watched) == ROW_COUNT
        reports.append(report)

        async def evaluate() -> tuple[int, int]:
            decision = await authorization.resolve(member.id, ANCHOR)
            return (
                sum(decision.field_readable(key) for key in ANCHOR_FIELDS),
                sum(decision.field_writable(key, "update") for key in ANCHOR_FIELDS),
            )

        cardinality, report = await measure(
            harness,
            monkeypatch,
            "nearly_full100_field_evaluation"
            if profile == "nearly_full_97"
            else "limited4_field_evaluation",
            partial(authenticated, evaluate),
        )
        expected = len(allowed_fields(profile, ANCHOR))
        assert cardinality == (expected, expected)
        reports.append(report)
        print(  # noqa: T201 - explicit sanitized baseline.
            json.dumps(
                {
                    "profile": profile,
                    "userFieldDomain": DOMAIN_SIZE,
                    "directRoles": 1,
                    "groupRoles": 1,
                    "groupMemberships": 1,
                    "samples": reports,
                },
                ensure_ascii=True,
            )
        )

    run_identity_scenario(scenario)
