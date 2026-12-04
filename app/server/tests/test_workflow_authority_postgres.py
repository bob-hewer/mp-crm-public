"""Caller-selected actors never grant another account's execution authority."""

from __future__ import annotations

import hashlib
import os
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.prepared_cache import prepared_caches
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordVersionChange
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.config import Settings
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context, execution_context
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.job_administration import JobAdministration
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.authority import require_publication_authority
from mp_crm.core.workflows.definition import Definition
from mp_crm.core.workflows.errors import (
    WorkflowConfigurationError,
)
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.i_repository import IWorkflowRepository
from mp_crm.core.workflows.machine import Checkpoint, advance
from mp_crm.core.workflows.run_starter import WorkflowRunStarter
from mp_crm.core.workflows.scheduler import WorkflowStepScheduler
from mp_crm.core.workflows.timer_models import schedule_request
from mp_crm.core.workflows.validation_errors import WorkflowValidationError
from mp_crm.orm.execution.tables import attempts, audit, events, jobs
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.reader import RecordReader
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import WorkerHost
from mp_crm.workers.ports import WorkerPorts
from mp_crm.workers.workflow_http import WorkflowHttpWorker
from tests.execution_support import (
    OBJECT,
    context,
    document,
    history,
    next_job,
    pending_jobs,
    setup,
)
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_trash_postgres import (
    OLD_ARCHIVE_DATE,
    cleanup_trash,
    maintenance,
    set_trash_date,
)
from tests.test_workflow_runtime_postgres import finish
from tests.value_assertions import nested_value

if TYPE_CHECKING:
    from pydantic import JsonValue

    from mp_crm.core.workflows.http_models import HttpStep
    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


def author_rules(*, write: bool = True) -> tuple[Permission, ...]:
    return (
        Permission("$admin.crm", "read", "all"),
        Permission("$admin.automations", "read", "all"),
        Permission("$admin.automations", "create", "all"),
        Permission("$admin.automations", "update", "all"),
        Permission("$admin.triggers", "update", "all"),
        Permission("$admin.webhooks", "update", "all"),
        Permission(OBJECT, "read", "all"),
        Permission(OBJECT, "create", "all" if write else "denied"),
    )


async def capability_author(
    harness: IdentityHarness, admin_id: UUID
) -> tuple[RecordResult, UUID]:
    role = await (await harness.container.get(AccessCatalogue)).create(
        admin_id, "Role", {"name": "Workflow author"}
    )
    policies = await harness.container.get(RolePolicies)
    repository = await harness.container.get(IAccessRepository)
    uow = await harness.container.get(IUnitOfWork)
    await policies.replace(
        admin_id, role.id, await uow.execute(repository.revision), author_rules()
    )
    grant = await (await harness.container.get(VirtualIdentities)).create(
        admin_id, display_name="Author without admin", role_ids=(role.id,)
    )
    return grant.identity.user, role.id


def draft(kind: str, actor: UUID, *, http: bool = False) -> dict[str, object]:
    timer = {
        "actorId": str(actor),
        "startAt": (datetime.now(UTC) - timedelta(seconds=2)).isoformat(),
    }
    trigger: dict[str, object] = {"kind": kind, "object_key": OBJECT}
    if kind == "schedule":
        trigger["config"] = {"timer": timer}
    elif kind == "field_date":
        trigger["config"] = {"timer": {"actorId": str(actor), "fieldKey": "dueAt"}}
    elif kind == "webhook":
        trigger["config"] = {
            "webhook": {
                "actorId": str(actor),
                "tokenHash": hashlib.sha256(b"a" * 32).hexdigest(),
            }
        }
    return {
        "name": "Authority",
        "trigger": trigger,
        "graph": {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {
                    "id": "effect",
                    "kind": "http" if http else "create",
                    "label": "Effect",
                    "config": {
                        "url": "https://example.test/forbidden",
                        "method": "POST",
                    }
                    if http
                    else {"objectKey": OBJECT, "values": {"name": "Authority effect"}},
                },
                {"id": "end", "kind": "end", "label": "End"},
            ],
            "edges": [
                {"source": "start", "target": "effect"},
                {"source": "effect", "target": "end"},
            ],
        },
    }


async def publish(
    harness: IdentityHarness, actor: UUID, source: dict[str, object]
) -> UUID:
    service = await harness.container.get(WorkflowAdministration)
    identity = uuid4()
    await service.save(actor, identity, 0, "Authority", source)
    await service.publish(actor, identity, 1)
    return identity


async def legacy_version(
    harness: IdentityHarness, publisher: UUID, source: dict[str, object], *, proof: bool
) -> PublishedWorkflow:
    definition = Definition.model_validate(source)
    identity = uuid4()
    repository = await harness.container.get(IWorkflowRepository)
    recorder = await harness.container.get(IChangeRecorder)
    uow = await harness.container.get(IUnitOfWork)

    async def operation() -> PublishedWorkflow:
        with actor_context(publisher):
            await repository.save(identity, 0, "Legacy", canonical_json(source))
            row = await repository.publish(
                identity, 1, definition.model_dump_json(), definition.checksum()
            )
            version = PublishedWorkflow(
                UUID(str(row["publishedVersionId"])), identity, definition
            )
            if proof:
                recorder.action(
                    "workflow.published",
                    "Workflow",
                    identity,
                    {"versionId": str(version.id)},
                )
            return version

    return await uow.execute(operation)


@pytest.mark.parametrize("kind", ["schedule", "field_date", "webhook"])
@pytest.mark.parametrize("target", ["admin", "System"])
def test_capability_only_author_cannot_publish_with_another_principal(
    kind: str, target: str
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, _ = await setup(harness)
        source = document()
        source["fields"] = {
            "name": {"type": "short_text"},
            "quantity": {"type": "integer"},
            "dueAt": {"type": "datetime"},
        }
        async with harness.database.engine.begin() as connection:
            await (await harness.container.get(SchemaApplier)).apply_definitions(
                connection, [parse_definition(source)]
            )
        author, _ = await capability_author(harness, admin.id)
        chosen = admin.id if target == "admin" else SYSTEM_USER_ID
        with pytest.raises(
            (WorkflowValidationError, ValueValidationError), match="publisher"
        ):
            await publish(harness, author.id, draft(kind, chosen))
        assert await (await harness.container.get(RecordReader)).count(OBJECT) == 1
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(jobs.c.id)) is None

    run_identity_scenario(scenario)


@pytest.mark.parametrize("proof", [False, True])
def test_legacy_actor_requires_exact_workflow_version_publication_evidence(
    *,
    proof: bool,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, _ = await setup(harness)
        author, _ = await capability_author(harness, admin.id)
        version = await legacy_version(
            harness, author.id, draft("schedule", author.id), proof=proof
        )
        runs = await harness.container.get(IWorkflowExecutionRepository)
        uow = await harness.container.get(IUnitOfWork)
        if proof:
            await uow.execute(
                lambda: require_publication_authority(runs, version, author.id)
            )
            unrelated = PublishedWorkflow(version.id, uuid4(), version.definition)
            with pytest.raises(WorkflowConfigurationError, match="republish"):
                await uow.execute(
                    lambda: require_publication_authority(runs, unrelated, author.id)
                )
        else:
            with pytest.raises(WorkflowConfigurationError, match="republish"):
                await uow.execute(
                    lambda: require_publication_authority(runs, version, author.id)
                )
        with pytest.raises(WorkflowConfigurationError, match="republish"):
            await uow.execute(
                lambda: require_publication_authority(runs, version, admin.id)
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("lane", ["timer", "step", "http"])
def test_unproven_legacy_jobs_fail_before_any_record_or_http_effect(lane: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        version = await legacy_version(
            harness,
            actor.id,
            draft("schedule", actor.id, http=lane == "http"),
            proof=False,
        )
        uow = await harness.container.get(IUnitOfWork)
        runs = await harness.container.get(IWorkflowExecutionRepository)
        scheduler = await harness.container.get(WorkflowStepScheduler)
        if lane == "timer":
            queue = await harness.container.get(IJobRepository)
            await uow.execute(
                lambda: queue.enqueue(
                    schedule_request(version, datetime.now(UTC) - timedelta(seconds=1))
                )
            )
        else:

            async def operation() -> None:
                state = Checkpoint.begin(version.definition.graph, {})
                if lane == "http":
                    state = advance(state)
                run = await runs.create(version, actor.id, uuid4().hex, "0" * 64, state)
                await scheduler.enqueue(run, context(actor.id))

            await uow.execute(operation)
        restarted = create_container(harness.settings)
        transport = ForbiddenTransport()
        try:
            if lane == "http":
                worker = WorkflowHttpWorker(
                    await restarted.get(WorkerPorts),
                    await restarted.get(IWorkflowExecutionRepository),
                    await restarted.get(WorkflowStepScheduler),
                    transport,
                )
                result = await next_job(worker.once)
            else:
                result = await next_job((await restarted.get(WorkerHost)).once)
            assert result.status == "failed"
        finally:
            await restarted.close()
        assert transport.calls == 0
        async with harness.database.engine.connect() as connection:
            message = await connection.scalar(select(attempts.c.failure_message))
        assert isinstance(message, str)
        assert "republish" in message
        assert await (await harness.container.get(RecordReader)).count(OBJECT) == 1

    run_identity_scenario(scenario)


@pytest.mark.parametrize("lane", ["starter", "step", "http"])
def test_system_can_author_but_never_be_workflow_effective_principal(lane: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        await (await harness.container.get(VirtualIdentities)).ensure_system()
        version = await legacy_version(
            harness,
            actor.id,
            draft("action", actor.id, http=lane == "http"),
            proof=True,
        )
        uow = await harness.container.get(IUnitOfWork)
        runs = await harness.container.get(IWorkflowExecutionRepository)
        scheduler = await harness.container.get(WorkflowStepScheduler)
        if lane == "starter":
            starter = await harness.container.get(WorkflowRunStarter)
            with (
                execution_context(maintenance()),
                pytest.raises(WorkflowConfigurationError, match="republish"),
            ):
                await uow.execute(
                    lambda: starter.start(
                        SYSTEM_USER_ID, version, uuid4().hex, "0" * 64, {}
                    )
                )
            return

        async def operation() -> None:
            state = Checkpoint.begin(version.definition.graph, {})
            if lane == "http":
                state = advance(state)
            run = await runs.create(
                version, SYSTEM_USER_ID, uuid4().hex, "0" * 64, state
            )
            await scheduler.enqueue(run, maintenance())

        await uow.execute(operation)
        restarted = create_container(harness.settings)
        transport = ForbiddenTransport()
        try:
            if lane == "http":
                result = await next_job(
                    WorkflowHttpWorker(
                        await restarted.get(WorkerPorts),
                        await restarted.get(IWorkflowExecutionRepository),
                        await restarted.get(WorkflowStepScheduler),
                        transport,
                    ).once
                )
            else:
                result = await next_job((await restarted.get(WorkerHost)).once)
            assert result.status == "failed"
        finally:
            await restarted.close()
        assert transport.calls == 0
        async with harness.database.engine.connect() as connection:
            assert "republish" in str(
                await connection.scalar(select(attempts.c.failure_message))
            )
        assert await (await harness.container.get(RecordReader)).count(OBJECT) == 1

    run_identity_scenario(scenario)


class ForbiddenTransport:
    def __init__(self) -> None:
        self.calls = 0

    async def send(self, step: HttpStep, key: str) -> dict[str, JsonValue]:
        del step, key
        self.calls += 1
        return {"unexpected": True}


def test_legacy_physical_delete_compatibility_requires_exact_immutable_old_event() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin, _ = await setup(harness)
        event_id, audit_id, record_id = uuid4(), uuid4(), uuid4()
        payload: dict[str, JsonValue] = {
            "version": 1,
            "eventId": str(event_id),
            "auditId": str(audit_id),
            "type": "record.delete",
            "objectKey": OBJECT,
            "recordId": str(record_id),
            "changedFields": [],
        }
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                audit.insert().values(
                    id=audit_id,
                    event_type="record.delete",
                    object_key=OBJECT,
                    record_id=record_id,
                    context_json=context(admin.id).encoded(),
                    details_json="{}",
                )
            )
            await connection.execute(
                events.insert().values(
                    id=event_id,
                    audit_id=audit_id,
                    event_type="record.delete",
                    object_key=OBJECT,
                    record_id=record_id,
                    context_json=context(admin.id).encoded(),
                    payload_json=canonical_json(payload),
                )
            )
        uow = await harness.container.get(IUnitOfWork)
        repository = await harness.container.get(IWorkflowExecutionRepository)
        assert await uow.execute(
            lambda: repository.legacy_physical_delete(
                event_id, OBJECT, record_id, payload
            )
        )
        assert not await uow.execute(
            lambda: repository.legacy_physical_delete(
                uuid4(), OBJECT, record_id, payload
            )
        )
        assert not await uow.execute(
            lambda: repository.legacy_physical_delete(
                event_id, "Other", record_id, payload
            )
        )
        for extra in ({"origin": "api"}, {"lifecycle": "trash"}):
            changed = {**payload, **extra}
            assert not await uow.execute(
                lambda changed=changed: repository.legacy_physical_delete(
                    event_id, OBJECT, record_id, changed
                )
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("stage", ["timer", "step"])
def test_deleted_publisher_after_enqueue_and_restart_cannot_execute(stage: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, _ = await setup(harness)
        author, _ = await capability_author(harness, admin.id)
        await publish(harness, author.id, draft("schedule", author.id))
        if stage == "step":
            assert (
                await next_job((await harness.container.get(WorkerHost)).once)
            ).status == "succeeded"
        # Trusted fixture of an identity removed by its domain owner/restore.
        await set_trash_date(harness, author.id, datetime.now(UTC))
        restarted = create_container(harness.settings)
        try:
            assert (
                await next_job((await restarted.get(WorkerHost)).once)
            ).status == "failed"
        finally:
            await restarted.close()
        assert await (await harness.container.get(RecordReader)).count(OBJECT) == 1

    run_identity_scenario(scenario)


@pytest.mark.parametrize("scope_after_enqueue", ["own", "denied"])
@pytest.mark.parametrize("kind", ["purge", "unrelate"])
def test_purge_read_own_subscription_never_receives_other_private_record_identity(
    scope_after_enqueue: str,
    kind: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, _ = await setup(harness)
        source = {
            **document(),
            "fields": {
                "name": {"type": "short_text", "required": True},
                "quantity": {"type": "integer", "defaultValue": 1},
                "owner": {"type": "relation"},
                "peer": {"type": "relation"},
            },
            "relations": {
                "owner": {
                    "kind": "many_to_one",
                    "sourceField": "owner",
                    "target": "User",
                },
                "peer": {
                    "kind": "many_to_one",
                    "sourceField": "peer",
                    "target": OBJECT,
                },
            },
            "access": {"ownerField": "owner"},
        }
        async with harness.database.engine.begin() as connection:
            await (await harness.container.get(SchemaApplier)).apply_definitions(
                connection, [parse_definition(source)]
            )
        author, role = await capability_author(harness, admin.id)
        uow = await harness.container.get(IUnitOfWork)
        repository = await harness.container.get(IAccessRepository)
        permissions = tuple(
            rule
            for rule in author_rules()
            if not (rule.object_key == OBJECT and rule.action == "read")
        )
        await (await harness.container.get(RolePolicies)).replace(
            admin.id,
            role,
            await uow.execute(repository.revision),
            (
                *permissions,
                Permission(OBJECT, "read", "own"),
                Permission("User", "read", "all"),
            ),
        )
        workflow = await publish(harness, author.id, draft(kind, author.id))
        authorization = await harness.container.get(RecordAuthorization)
        decision = await uow.execute(lambda: authorization.resolve(admin.id, OBJECT))
        commands = await harness.container.get(AuthorizedRecordCommands)
        peer = await commands.create(
            admin.id,
            OBJECT,
            RecordCreate(
                decision.model_revision,
                {"name": "Visible peer", "owner": str(author.id)},
            ),
        )
        own = await commands.create(
            admin.id,
            OBJECT,
            RecordCreate(
                decision.model_revision,
                {"name": "Owned", "owner": str(author.id), "peer": str(peer.id)},
            ),
        )
        other = await commands.create(
            admin.id,
            OBJECT,
            RecordCreate(
                decision.model_revision,
                {"name": "Private", "owner": str(admin.id), "peer": str(peer.id)},
            ),
        )
        writer = await harness.container.get(RecordWriter)
        for row in (own, other):
            await writer.delete(OBJECT, row.id, row.version, actor_id=admin.id)
            await set_trash_date(harness, row.id, OLD_ARCHIVE_DATE)
        await cleanup_trash(harness)
        async with harness.database.engine.connect() as connection:
            payloads = tuple(
                (
                    await connection.execute(
                        select(jobs.c.payload_json).where(
                            jobs.c.handler == "workflow.event"
                        )
                    )
                ).scalars()
            )
        assert len(payloads) == 1
        assert str(own.id) in payloads[0]
        assert str(other.id) not in payloads[0]
        worker = await harness.container.get(WorkerHost)
        if scope_after_enqueue == "denied":
            await (await harness.container.get(RolePolicies)).replace(
                admin.id,
                role,
                await uow.execute(repository.revision),
                (*permissions, Permission(OBJECT, "read", "denied")),
            )
            assert (await next_job(worker.once)).status == "failed"
        else:
            await finish(harness.container)
        runs = await harness.container.get(IWorkflowExecutionRepository)
        assert len(await uow.execute(lambda: runs.page(workflow, 10, 0))) == (
            1 if scope_after_enqueue == "own" else 0
        )
        rows = await (await harness.container.get(RecordReader)).list(OBJECT, 10, 0)
        assert [row.values["name"] for row in rows].count("Authority effect") == (
            1 if scope_after_enqueue == "own" else 0
        )

    run_identity_scenario(scenario)


def test_purge_filters_use_current_publisher_visibility_instead_of_system() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        author, role = await capability_author(harness, admin.id)
        source = draft("purge", author.id)
        source["trigger"] = {
            "kind": "purge",
            "object_key": OBJECT,
            "config": {
                "event": {"filters": [{"field": "quantity", "op": "eq", "value": 1}]}
            },
        }
        await publish(harness, author.id, source)
        uow = await harness.container.get(IUnitOfWork)
        repository = await harness.container.get(IAccessRepository)
        await (await harness.container.get(RolePolicies)).replace(
            admin.id,
            role,
            await uow.execute(repository.revision),
            (*author_rules(), Permission(OBJECT, "read", "denied", "quantity")),
        )
        await (await harness.container.get(RecordWriter)).delete(
            OBJECT, item.id, item.version
        )
        await set_trash_date(harness, item.id, OLD_ARCHIVE_DATE)
        await cleanup_trash(harness)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(jobs.c.id).where(jobs.c.handler == "workflow.event")
                )
                is None
            )
        assert await (await harness.container.get(RecordReader)).count(OBJECT) == 0

    run_identity_scenario(scenario)


def test_trash_delete_rechecks_current_row_visibility_before_invocation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        source = {
            **document(),
            "fields": {
                "name": {"type": "short_text", "required": True},
                "quantity": {"type": "integer", "defaultValue": 1},
                "owner": {"type": "relation"},
            },
            "relations": {
                "owner": {
                    "kind": "many_to_one",
                    "sourceField": "owner",
                    "target": "User",
                }
            },
            "access": {"ownerField": "owner"},
        }
        async with harness.database.engine.begin() as connection:
            await (await harness.container.get(SchemaApplier)).apply_definitions(
                connection, [parse_definition(source)]
            )
        author, role = await capability_author(harness, admin.id)
        uow = await harness.container.get(IUnitOfWork)
        repository = await harness.container.get(IAccessRepository)
        policies = await harness.container.get(RolePolicies)
        await policies.replace(
            admin.id,
            role,
            await uow.execute(repository.revision),
            (*author_rules(), Permission(OBJECT, "delete", "all")),
        )
        await publish(harness, author.id, draft("delete", author.id))
        authorization = await harness.container.get(RecordAuthorization)
        decision = await uow.execute(lambda: authorization.resolve(author.id, OBJECT))
        with actor_context(author.id):
            await (await harness.container.get(AuthorizedRecordCommands)).delete(
                author.id,
                OBJECT,
                item.id,
                RecordVersionChange(item.version, decision.model_revision),
            )
        permissions = tuple(
            rule
            for rule in author_rules()
            if not (rule.object_key == OBJECT and rule.action == "read")
        )
        await policies.replace(
            admin.id,
            role,
            await uow.execute(repository.revision),
            (*permissions, Permission(OBJECT, "read", "own")),
        )
        assert (
            await next_job((await harness.container.get(WorkerHost)).once)
        ).status == "failed"
        assert await (await harness.container.get(RecordReader)).count(OBJECT) == 0

    run_identity_scenario(scenario)


@pytest.mark.parametrize("revoke", [False, True])
def test_purge_uses_system_initiator_but_only_publisher_current_acl(
    *,
    revoke: bool,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        author, role = await capability_author(harness, admin.id)
        await publish(harness, author.id, draft("purge", author.id))
        if revoke:
            uow = await harness.container.get(IUnitOfWork)
            repository = await harness.container.get(IAccessRepository)
            await (await harness.container.get(RolePolicies)).replace(
                admin.id,
                role,
                await uow.execute(repository.revision),
                author_rules(write=False),
            )
        await (await harness.container.get(RecordWriter)).delete(
            OBJECT, item.id, item.version
        )
        await set_trash_date(harness, item.id, OLD_ARCHIVE_DATE)
        await cleanup_trash(harness)
        worker = await harness.container.get(WorkerHost)
        if revoke:
            assert (await next_job(worker.once)).status == "failed"
            assert (await worker.once()).status == "idle"
        else:
            await finish(harness.container)
        reader = await harness.container.get(RecordReader)
        assert await reader.count(OBJECT) == (0 if revoke else 1)
        if not revoke:
            created = (await reader.list(OBJECT, 10, 0))[0]
            assert created.created_by == SYSTEM_USER_ID
            entry = (await history(harness, created.id))[0]
            assert nested_value(entry, "context", "actorUserId") == str(SYSTEM_USER_ID)
            assert nested_value(entry, "context", "effectiveUserId") == str(author.id)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("stage", ["timer", "step"])
@pytest.mark.parametrize("use_cache", [False, True])
def test_blocked_publisher_after_enqueue_restart_and_retry_never_gains_other_authority(
    stage: str,
    *,
    use_cache: bool,
) -> None:
    redis = _REDIS_URL
    if use_cache and redis is None:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")

    async def scenario(harness: IdentityHarness) -> None:
        admin, _ = await setup(harness)
        author, role = await capability_author(harness, admin.id)
        await publish(harness, author.id, draft("schedule", author.id))
        await harness.install_runtime()
        settings = Settings.model_validate(
            harness.settings.model_dump()
            | {
                "cache_redis_url": redis if use_cache else "",
                "cache_namespace": "worker-authority-" + uuid4().hex,
            }
        )
        if stage == "step":
            assert (
                await next_job((await harness.container.get(WorkerHost)).once)
            ).status == "succeeded"
        uow = await harness.container.get(IUnitOfWork)
        accounts = await harness.container.get(IAccountRepository)
        blocked = await uow.execute(
            lambda: accounts.set_blocked(author, blocked=True, actor_id=admin.id)
        )
        restarted = create_container(settings)
        try:
            async with prepared_caches(restarted, role="worker"):
                assert (
                    await next_job((await restarted.get(WorkerHost)).once)
                ).status == "failed"
        finally:
            await restarted.close()
        async with harness.database.engine.connect() as connection:
            failed = (
                (
                    await connection.execute(
                        select(jobs).where(jobs.c.status == "failed")
                    )
                )
                .mappings()
                .one()
            )
        await uow.execute(
            lambda: accounts.set_blocked(blocked, blocked=False, actor_id=admin.id)
        )
        policies = await harness.container.get(RolePolicies)
        repository = await harness.container.get(IAccessRepository)
        await policies.replace(
            admin.id,
            role,
            await uow.execute(repository.revision),
            author_rules(write=False),
        )
        await (await harness.container.get(JobAdministration)).retry(
            admin.id, failed["id"], failed["version"]
        )
        restarted = create_container(settings)
        try:
            async with prepared_caches(restarted, role="worker"):
                worker = await restarted.get(WorkerHost)
                outcomes: list[str] = []
                handlers = (await restarted.get(HandlerRegistry)).keys()
                for _ in range(5):
                    result = await next_job(
                        worker.once,
                        pending_work=lambda: pending_jobs(harness.database, handlers),
                    )
                    if result.status == "idle":
                        break
                    outcomes.append(result.status)
                assert "failed" in outcomes
        finally:
            await restarted.close()
        assert await (await harness.container.get(RecordReader)).count(OBJECT) == 1

    run_identity_scenario(scenario)
