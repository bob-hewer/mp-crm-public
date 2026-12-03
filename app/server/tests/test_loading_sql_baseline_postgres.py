"""Bounded real SQL baselines without storing parameters or authentication tokens."""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import dataclass, field
from functools import partial
from time import perf_counter
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import event

from mp_crm.api.field_editing_live import FieldEditingLive
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.access.system_roles import SystemRoles
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.records.field_editing import FieldAddress
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from sqlalchemy.engine import Connection

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
SIZES = (1, 10, 50)


@dataclass
class SqlSample:
    statements: Counter[str] = field(default_factory=Counter[str])
    elapsed_ms: float = 0
    _starts: dict[int, float] = field(default_factory=dict[int, float])

    def before(
        self,
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        context: object,
        _executemany: object,
    ) -> None:
        signature = re.sub(r"[a-f0-9]{32}", "IDENTITY", " ".join(statement.split()))
        self.statements[signature] += 1
        self._starts[id(context)] = perf_counter()

    def after(
        self,
        _connection: Connection,
        _cursor: object,
        _statement: str,
        _parameters: object,
        context: object,
        _executemany: object,
    ) -> None:
        self.elapsed_ms += (perf_counter() - self._starts.pop(id(context))) * 1000

    def report(self, operation: str, size: int, wall_ms: float) -> dict[str, object]:
        return {
            "operation": operation,
            "size": size,
            "sqlCount": self.statements.total(),
            "sqlElapsedMs": round(self.elapsed_ms, 2),
            "wallMs": round(wall_ms, 2),
            "duplicates": [
                {"signature": signature, "count": count}
                for signature, count in self.statements.most_common()
                if count > 1
            ],
        }


async def measure[T](
    harness: IdentityHarness,
    operation: str,
    size: int,
    execute: Callable[[], Awaitable[T]],
) -> tuple[T, dict[str, object]]:
    sample = SqlSample()
    engine = harness.database.engine.sync_engine
    event.listen(engine, "before_cursor_execute", sample.before)
    event.listen(engine, "after_cursor_execute", sample.after)
    started = perf_counter()
    try:
        result = await execute()
    finally:
        event.remove(engine, "before_cursor_execute", sample.before)
        event.remove(engine, "after_cursor_execute", sample.after)
    return result, sample.report(operation, size, (perf_counter() - started) * 1000)


def documents() -> list[dict[str, object]]:
    return [
        {
            "formatVersion": 2,
            "key": "LoadingAnchor",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                **{f"field{index}": {"type": "short_text"} for index in range(1, 50)},
                "targets": {"type": "relation_many"},
            },
            "relations": {
                "targets": {
                    "kind": "many_to_many",
                    "sourceField": "targets",
                    "target": "LoadingTarget",
                },
            },
        },
        {
            "formatVersion": 2,
            "key": "LoadingTarget",
            "titleField": "name",
            "fields": {"name": {"type": "short_text", "required": True}},
        },
    ]


async def seed(
    harness: IdentityHarness,
) -> tuple[list[RecordResult], RecordResult]:
    await apply_test_definitions(harness, documents())
    writer = await harness.container.get(RecordWriter)
    anchors = [
        await writer.create("LoadingAnchor", {"name": f"Anchor {index}"})
        for index in range(50)
    ]
    target = await writer.create("LoadingTarget", {"name": "Target"})
    return anchors, target


async def benchmark_actor(
    harness: IdentityHarness, *, common_role: bool
) -> tuple[RecordResult, str]:
    admin = await harness.bootstrap()
    if not common_role:
        return admin, "admin@example.com"
    users = await harness.container.get(UserAdministration)
    actor = await users.create(
        admin.id,
        email="baseline@example.com",
        display_name="Common reader",
        password=password_value(),
    )
    common = await (await harness.container.get(SystemRoles)).ensure()
    repository = await harness.container.get(IAccessRepository)
    uow = await harness.container.get(IUnitOfWork)
    revision = await uow.execute(repository.revision, read=True)
    bindings = await harness.container.get(AccessBindings)
    await bindings.set(
        admin.id,
        BindingChange("user_role", actor.id, common.id, revision, enabled=True),
    )
    return actor, "baseline@example.com"


def watched_size(frame: dict[str, object]) -> int:
    assert "error" not in frame
    fields = frame.get("fields")
    assert isinstance(fields, (tuple, list))
    return len(cast("tuple[object, ...] | list[object]", fields))


@pytest.mark.parametrize("common_role", [False, True])
def test_field_watch_and_relation_preview_sql_baseline(*, common_role: bool) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, email = await benchmark_actor(harness, common_role=common_role)
        anchors, target = await seed(harness)
        relations = await harness.container.get(AuthorizedRelations)
        authorization = await harness.container.get(RecordAuthorization)
        uow = await harness.container.get(IUnitOfWork)
        decision = await uow.execute(
            lambda: authorization.resolve(actor.id, "LoadingAnchor"), read=True
        )
        addresses = tuple(
            RelationAddress(
                "LoadingAnchor", "targets", RecordReference("LoadingAnchor", anchor.id)
            )
            for anchor in anchors
        )
        for anchor, address in zip(anchors, addresses, strict=True):
            await relations.mutate(
                actor.id,
                RelationRequest(
                    address,
                    anchor.version,
                    decision.model_revision,
                    "link",
                    RecordReference("LoadingTarget", target.id),
                ),
            )
        editing = await harness.container.get(FieldEditing)
        login = await harness.container.get(LoginService)
        grant = await login.login(email, password_value(), "baseline")
        sessions = await harness.container.get(SessionAccess)
        fields = tuple(
            FieldAddress("LoadingAnchor", anchors[0].id, key)
            for key in ("name", *(f"field{index}" for index in range(1, 50)))
        )
        record_fields = tuple(
            FieldAddress("LoadingAnchor", anchor.id, "name") for anchor in anchors
        )
        reports: list[dict[str, object]] = []
        batch_counts: list[object] = []
        preview_counts: list[object] = []
        for size in SIZES:
            selected = fields[:size]

            async def individually(
                selected: tuple[FieldAddress, ...] = selected,
            ) -> None:
                for address in selected:
                    await editing.snapshot(actor.id, address)

            _, report = await measure(
                harness, "single_snapshot_loop", size, individually
            )
            reports.append(report)
            snapshots, report = await measure(
                harness,
                "batch_presence",
                size,
                partial(editing.snapshots, actor.id, selected, values=False),
            )
            assert len(snapshots) == size
            assert all(
                "record" not in item and "value" not in item for item in snapshots
            )
            reports.append(report)
            batch_counts.append(report["sqlCount"])
            current, report = await measure(
                harness,
                "batch_values",
                size,
                partial(editing.snapshots, actor.id, selected),
            )
            assert len(current) == size
            assert all("record" in item and "value" in item for item in current)
            reports.append(report)
            record_presence, report = await measure(
                harness,
                "batch_presence_records",
                size,
                partial(
                    editing.snapshots, actor.id, record_fields[:size], values=False
                ),
            )
            assert len(record_presence) == size
            reports.append(report)
            live = FieldEditingLive(editing, sessions, grant.token)
            frame = json.dumps(
                {
                    "type": "field.watch",
                    "requestId": str(uuid4()),
                    "addresses": [
                        {
                            "objectKey": address.object_key,
                            "recordId": str(address.record_id),
                            "fieldKey": address.field_key,
                        }
                        for address in selected
                    ],
                }
            )
            watched, report = await measure(
                harness, "watch_batch_with_auth", size, partial(live.receive, frame)
            )
            assert watched_size(watched) == size
            reports.append(report)
            pages, report = await measure(
                harness,
                "relation_previews",
                size,
                partial(
                    relations.previews, actor.id, addresses[:size], "LoadingTarget"
                ),
            )
            assert len(pages) == size
            assert all(
                page.total == 1 and page.items[0].id == target.id
                for page in pages.values()
            )
            reports.append(report)
            preview_counts.append(report["sqlCount"])
        # Adding fields of the same record must not add authentication, registry,
        # record-value or per-field-state SQL reads to a presence batch.
        assert len(set(batch_counts)) == 1
        assert len(set(preview_counts)) == 1
        print(  # noqa: T201 - explicit baseline output, no parameters.
            json.dumps(
                {
                    "actor": "common" if common_role else "administrator",
                    "samples": reports,
                },
                ensure_ascii=True,
            )
        )

    run_identity_scenario(scenario)
