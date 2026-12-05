"Shared execution acceptance fixtures, never connected to owner databases."

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from uuid import uuid4

from sqlalchemy import and_, func, or_, select, tuple_, update

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.errors import RetryableJobError
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.models import HandlerKey, JobRequest
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.orm.execution.tables import audit, jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from mp_crm.workers.host import WorkerHost
from mp_crm.workers.ports import WorkerPorts
from mp_crm.workers.record_update import RecordUpdateHandler

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from uuid import UUID


if TYPE_CHECKING:
    from mp_crm.core.execution.i_job_handler import IJobHandler
    from mp_crm.core.execution.models import RunResult
    from mp_crm.orm.database import Database
    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

OBJECT = "ExecutionItem"
ALREADY_DUE = datetime(2024, 1, 1, tzinfo=UTC)


async def backdate_immediate_jobs(
    database: Database, handler: HandlerKey, at: datetime = ALREADY_DUE
) -> None:
    """Make freshly enqueued work eligible throughout a one-shot claim race."""
    async with database.engine.begin() as connection:
        await connection.execute(
            update(jobs)
            .where(
                jobs.c.handler == handler.name,
                jobs.c.handler_version == handler.version,
                jobs.c.status == "queued",
                jobs.c.run_at == jobs.c.created_at,
            )
            .values(run_at=at)
        )


async def next_job(
    once: Callable[[], Awaitable[RunResult]],
    *,
    pending_work: Callable[[], Awaitable[bool]] | None = None,
) -> RunResult:
    """Wait for expected durable work without treating one missed claim as terminal."""
    deadline = asyncio.get_running_loop().time() + 5
    while (result := await once()).status == "idle":
        if pending_work is not None and not await pending_work():
            break
        assert asyncio.get_running_loop().time() < deadline, "Expected a due worker job"
        await asyncio.sleep(0.05)
    return result


async def pending_jobs(
    database: Database,
    handlers: tuple[HandlerKey, ...],
    *,
    expected_job: UUID | None = None,
) -> bool:
    # An explicitly expected recovery job must not be mistaken for an
    # empty queue. Unrelated future timers remain outside the drain.
    now = func.clock_timestamp()
    eligible = or_(
        and_(
            jobs.c.status == "queued",
            or_(jobs.c.run_at <= now, jobs.c.run_at == jobs.c.created_at),
        ),
        and_(jobs.c.status == "running", jobs.c.leased_until <= now),
    )
    if expected_job is not None:
        eligible = or_(
            eligible,
            and_(
                jobs.c.id == expected_job,
                jobs.c.status.in_(("queued", "running")),
            ),
        )
    pending = (
        select(jobs.c.id)
        .where(
            jobs.c.history_purged_at.is_(None),
            tuple_(jobs.c.handler, jobs.c.handler_version).in_(
                [(handler.name, handler.version) for handler in handlers]
            ),
            eligible,
        )
        .limit(1)
    )

    async with database.engine.connect() as connection:
        return await connection.scalar(pending) is not None


def document(*, calculations: bool = False) -> dict[str, object]:
    fields: dict[str, object] = {
        "name": {"type": "short_text", "required": True},
        "quantity": {"type": "integer", "defaultValue": 1},
    }
    if calculations:
        fields["doubled"] = {
            "type": "integer",
            "formula": {"enabled": True, "expression": "quantity * 2"},
        }
    return {
        "formatVersion": 2,
        "persistence": "physical",
        "key": OBJECT,
        "titleField": "name",
        "fields": fields,
    }


async def setup(
    harness: IdentityHarness, *, calculations: bool = False
) -> tuple[RecordResult, RecordResult]:
    admin = await harness.bootstrap()
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(
            connection, [parse_definition(document(calculations=calculations))]
        )
    commands = await harness.container.get(AuthorizedRecordCommands)
    authorization = await harness.container.get(RecordAuthorization)
    uow = await harness.container.get(IUnitOfWork)

    async def resolve_revision() -> str:
        return (await authorization.resolve(admin.id, OBJECT)).model_revision

    revision = await uow.execute(resolve_revision)
    item = await commands.create(
        admin.id, OBJECT, RecordCreate(revision, {"name": "Initial"})
    )
    return admin, item


def context(user_id: UUID) -> ExecutionContext:
    return ExecutionContext(user_id, user_id, uuid4(), origin="api")


def update_payload(item: RecordResult, name: str = "Changed") -> dict[str, object]:
    return {
        "objectKey": item.object_key,
        "recordId": str(item.id),
        "expectedVersion": item.version,
        "modelRevision": item.model_revision,
        "values": {"name": name},
    }


def request(
    admin: RecordResult, item: RecordResult, *, key: str | None = None
) -> JobRequest:
    return JobRequest(
        HandlerKey("records.update", 1),
        update_payload(item),
        context(admin.id),
        idempotency_key=key,
    )


async def history(
    harness: IdentityHarness, record_id: UUID
) -> tuple[dict[str, object], ...]:
    async with harness.database.engine.connect() as connection:
        rows = (
            await connection.execute(
                select(audit)
                .where(audit.c.record_id == record_id)
                .order_by(audit.c.sequence)
            )
        ).mappings()
        return tuple(
            {
                "type": row["event_type"],
                "details": json.loads(row["details_json"]),
                "context": json.loads(row["context_json"]),
            }
            for row in rows
        )


class ExpectedRollbackError(RuntimeError):
    pass


class ProbeHandler:
    """Real authorized write plus deterministic failure/cancellation points."""

    key = HandlerKey("test.record-update", 1)

    def __init__(
        self, commands: AuthorizedRecordCommands, outcomes: tuple[str, ...] = ()
    ) -> None:
        self._delegate = RecordUpdateHandler(commands)
        self._outcomes = outcomes
        self.calls = 0
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    def validate(self, payload: dict[str, object]) -> dict[str, object]:
        return self._delegate.validate(payload)

    async def execute(
        self, context: ExecutionContext, payload: dict[str, object]
    ) -> None:
        await self._delegate.execute(context, payload)
        index = self.calls
        self.calls += 1
        outcome = self._outcomes[index] if index < len(self._outcomes) else "success"
        if outcome == "hold":
            self.started.set()
            await self.release.wait()
        elif outcome == "retry":
            raise RetryableJobError
        elif outcome == "terminal":
            raise ExpectedRollbackError


async def worker(harness: IdentityHarness, handler: IJobHandler) -> WorkerHost:
    return WorkerHost(
        WorkerPorts(
            await harness.container.get(SqlAlchemyUnitOfWork),
            await harness.container.get(IUnitOfWork),
            await harness.container.get(IJobRepository),
            HandlerRegistry((handler,)),
            await harness.container.get(IAccountRepository),
            await harness.container.get(IChangeRecorder),
        )
    )
