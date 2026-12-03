"""Human tasks pause and resume the same pinned execution, in one transaction."""

from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from typing import Literal
from uuid import UUID, uuid4

from pydantic import JsonValue

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.configuration.phone_defaults import PhoneDefaults
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context, ensure_context
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.execution.user_notifications import IUserNotificationRepository
from mp_crm.core.identity.errors import IdentityAccessDeniedError
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import blocked_at
from mp_crm.core.workflows.execution_models import WORKFLOW_HANDLER, WorkflowRun
from mp_crm.core.workflows.form_templates import prepare_form
from mp_crm.core.workflows.human_models import HumanField, HumanSpec, HumanTask
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.i_human_repository import IWorkflowHumanRepository
from mp_crm.core.workflows.machine import (
    EffectResult,
    advance,
    advance_with_output,
    argument_context,
    arguments,
    current_node,
)
from mp_crm.core.workflows.scheduler import WorkflowStepScheduler
from mp_crm.core.workflows.task_records import WorkflowTaskRecords
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.operation_scope import record_operation
from mp_crm.relations.models import RecordReference


@dataclass(frozen=True)
class WorkflowHumanPorts:
    uow: IUnitOfWork
    accounts: IAccountRepository
    tasks: IWorkflowHumanRepository
    runs: IWorkflowExecutionRepository
    jobs: IJobRepository
    scheduler: WorkflowStepScheduler
    recorder: IChangeRecorder
    queries: AuthorizedRecordQueries
    authorization: RecordAuthorization
    task_records: WorkflowTaskRecords
    notifications: IUserNotificationRepository
    phone_defaults: PhoneDefaults


MAX_PAGE = 100
BACKFILL_BATCH = 25


class WorkflowHumanTasks:
    def __init__(self, ports: WorkflowHumanPorts) -> None:
        self._ports = ports

    async def _active(self, actor_id: UUID) -> None:
        actor = await self._ports.accounts.get(actor_id)
        if actor is None or blocked_at(actor) is not None:
            raise IdentityAccessDeniedError

    async def _reply(
        self, task: HumanTask, response: dict[str, JsonValue]
    ) -> dict[str, JsonValue]:
        spec = task.spec

        def inherits_country(field: HumanField) -> bool:
            return (
                field.kind in {"phone", "multi_phone"}
                and field.config.get("defaultCountry") is None
            )

        if any(
            inherits_country(entry)
            for field in spec.fields
            for entry in (field, *field.columns)
        ):
            defaults = await self._ports.phone_defaults.get(task.assignee_id)

            def adjusted(field: HumanField) -> HumanField:
                if field.columns:
                    return field.model_copy(
                        update={
                            "columns": tuple(
                                adjusted(column) for column in field.columns
                            )
                        }
                    )
                if inherits_country(field):
                    return field.model_copy(
                        update={
                            "config": {
                                **field.config,
                                "defaultCountry": defaults.default_country,
                            }
                        }
                    )
                return field

            spec = spec.model_copy(
                update={"fields": tuple(adjusted(field) for field in spec.fields)}
            )
        return spec.reply(task.kind, response)

    async def validate_spec(self, spec: HumanSpec, actor_id: UUID) -> UUID:
        """Check the current assignee without creating a task or checkpoint."""
        assignee_id = (
            actor_id if spec.delivery == "inline" else spec.assignee_id or actor_id
        )
        await self._active(assignee_id)
        return assignee_id

    async def open_first_inline(self, run: WorkflowRun, job_id: UUID) -> None:
        """Consume this invocation's uncommitted trigger job under the normal fence."""
        claim = await self._ports.jobs.claim(
            (WORKFLOW_HANDLER,), uuid4(), timedelta(seconds=45), job_id=job_id
        )
        if claim is None:
            fail_conflict("Could not claim the initial workflow prompt")
        attached = replace(run, job_id=job_id)
        checkpoint, output = advance_with_output(attached.checkpoint)
        prompt = await self._ports.runs.checkpoint(attached, checkpoint, output)
        await self._ports.runs.attach_job(prompt, job_id)
        await self.suspend(replace(prompt, job_id=job_id))
        await self._ports.jobs.complete(claim)

    async def suspend(self, run: WorkflowRun) -> None:
        """Called by the fenced worker inside its existing transaction."""
        node = current_node(run.checkpoint)
        if node.kind not in ("approval", "form"):
            fail_value("Node is not a human interaction")
        frame = run.checkpoint.frames[-1]
        spec = prepare_form(node).render(
            argument_context(run.checkpoint),
            run.checkpoint.value_bindings.get("/".join((*frame.graph_path, node.id))),
        )
        await self._wait(run, spec, node.kind, conflict=False)

    async def suspend_conflict(self, run: WorkflowRun, spec: HumanSpec) -> None:
        await self._wait(run, spec, "form", conflict=True)

    async def _wait(
        self,
        run: WorkflowRun,
        spec: HumanSpec,
        kind: Literal["form", "approval"],
        *,
        conflict: bool,
    ) -> None:
        node = current_node(run.checkpoint)
        existing = run.checkpoint.conflict_task_id if conflict else None
        task_id = UUID(existing) if existing else uuid4()
        assignee_id = await self.validate_spec(spec, run.actor_id)
        waiting = await self._ports.runs.checkpoint(
            run,
            run.checkpoint.model_copy(
                update={
                    "status": "waiting",
                    "conflict_task_id": str(task_id) if conflict else None,
                }
            ),
        )
        task = HumanTask(
            id=task_id,
            run_id=run.id,
            run_revision=waiting.revision,
            assignee_id=assignee_id,
            kind=kind,
            spec=spec,
            status="pending",
            created_at=datetime.now(UTC),
        )
        if existing:
            previous = await self._ports.tasks.get(task_id)
            assignee_id = previous.assignee_id
            await self._ports.tasks.refresh(task_id, waiting.revision, spec)
        else:
            await self._ports.tasks.create(task)
            if spec.delivery == "task":
                await self._ports.task_records.create(task)
                await self._attach_sources(run, task, conflict=conflict)
        if spec.delivery == "task":
            await self._ports.notifications.deliver(
                assignee_id,
                "workflow_request",
                f"workflow-wait:{run.id}:{waiting.revision}",
                {
                    "taskId": str(task_id),
                    "runId": str(run.id),
                    "nodeId": node.id,
                    "title": spec.title,
                    **(
                        {"titleKey": spec.title_key}
                        if spec.title_key is not None
                        else {}
                    ),
                    "runRevision": waiting.revision,
                },
            )
        self._ports.recorder.action(
            "workflow.waiting",
            "WorkflowRun",
            run.id,
            {"taskId": str(task.id), "nodeId": node.id},
        )

    async def _attach_sources(
        self, run: WorkflowRun, task: HumanTask, *, conflict: bool
    ) -> None:
        if conflict:
            record_id = arguments(run.checkpoint).get("recordId")
            if not isinstance(record_id, str):
                return
            object_key, records = "Task", (UUID(record_id),)
        else:
            version = await self._ports.runs.version(run.version_id)
            object_key = version.definition.trigger.object_key
            if not object_key or run.checkpoint.inputs.get("objectKey") != object_key:
                return
            records = source_ids(run)
        await self._ports.tasks.attach_sources(task.id, object_key, records)
        if len(records) == 1:
            await self._ports.task_records.attach_source(
                task, RecordReference(object_key, records[0])
            )

    async def pending(
        self, actor_id: UUID, limit: int = 50, offset: int = 0
    ) -> tuple[HumanTask, ...]:
        if not 1 <= limit <= MAX_PAGE or offset < 0:
            fail_value("Invalid human task page")

        async def operation() -> tuple[HumanTask, ...]:
            await self._active(actor_id)
            decision = await self._ports.authorization.resolve(actor_id, "Task")
            decision.require("read")
            return await self._ports.tasks.pending(actor_id, limit, offset, decision)

        with record_operation(frozenset({"User", "Group", "Role", "Task"})):
            return await self._ports.uow.execute(operation, read=True)

    async def inline_pending(
        self, actor_id: UUID, run_id: UUID | None = None
    ) -> tuple[HumanTask, ...]:
        async def operation() -> tuple[HumanTask, ...]:
            await self._active(actor_id)
            return await self._ports.tasks.inline_pending(actor_id, run_id)

        return await self._ports.uow.execute(operation, read=True)

    async def cancel(self, run_id: UUID) -> None:
        for task in await self._ports.tasks.cancel(run_id):
            if task.spec.delivery == "task":
                await self._ports.task_records.finish(task)

    async def finish_conflict(self, run: WorkflowRun) -> None:
        if run.checkpoint.conflict_task_id:
            task_id = UUID(run.checkpoint.conflict_task_id)
            await self._ports.tasks.complete(task_id, run.checkpoint.conflict_inputs)
            await self._ports.task_records.finish(await self._ports.tasks.get(task_id))

    async def _authorize_task(self, actor_id: UUID, task: HumanTask) -> None:
        if task.assignee_id != actor_id:
            raise IdentityAccessDeniedError
        if task.spec.delivery == "task":
            await self._ports.queries.get(actor_id, "Task", task.id)
        else:
            await self._active(actor_id)

    async def details(self, actor_id: UUID, task_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            task = await self._ports.tasks.get(task_id)
            await self._authorize_task(actor_id, task)
            run = await self._ports.runs.get(task.run_id)
            version = await self._ports.runs.version(run.version_id)
            sources = await self._source_labels(
                actor_id, version.definition.trigger.object_key, run
            )
            return {
                "task": task.public(),
                "workflow": {
                    "id": str(version.workflow_id),
                    "name": version.definition.name,
                },
                "sources": sources,
            }

        return await self._ports.uow.execute(operation, read=True)

    async def _source_labels(
        self, actor_id: UUID, object_key: str | None, run: WorkflowRun
    ) -> list[dict[str, object]]:
        inputs = run.checkpoint.inputs
        if not object_key or inputs.get("objectKey") != object_key:
            return []
        selected = source_ids(run)
        if not selected:
            return []
        rows = await self._ports.queries.labels_by_ids(
            actor_id, object_key, tuple(selected), optional=True
        )
        return [{**row, "objectKey": object_key} for row in rows]

    async def backfill(self) -> None:
        """Populate ordinary Tasks for waits created before the projection existed."""

        async def batch() -> int:
            ids = await self._ports.tasks.reconciliation_candidates(BACKFILL_BATCH)
            for task_id in ids:
                task = await self._ports.tasks.get(task_id)
                if task.status == "pending":
                    account = await self._ports.accounts.get(task.assignee_id)
                    await self._ports.task_records.create(
                        task, assign=account is not None and account.deleted_at is None
                    )
                else:
                    await self._ports.task_records.finish(task)
            return len(ids)

        with ensure_context(), record_operation(frozenset({"Task", "User"})):
            while await self._ports.uow.execute(batch) == BACKFILL_BATCH:
                pass

    async def resolve(
        self,
        actor_id: UUID,
        task_id: UUID,
        response: dict[str, JsonValue],
        *,
        revision: int | None = None,
    ) -> HumanTask:
        canonical_json(response)

        async def operation() -> HumanTask:
            await self._ports.accounts.lock_administration()
            await self._active(actor_id)
            task = await self._ports.tasks.get(task_id)
            await self._authorize_task(actor_id, task)
            run = await self._ports.runs.get(task.run_id, lock=True)
            task = await self._ports.tasks.get(task_id)
            retry = run.checkpoint.conflict_task_id == str(task_id)
            if (retry or revision is not None) and revision != task.run_revision:
                fail_conflict("Обновите запрос перед отправкой ответа")
            reply = await self._reply(task, response)
            if (
                retry
                and task.status == "pending"
                and run.status in {"queued", "running"}
                and run.checkpoint.status == "running"
                and all(
                    run.checkpoint.conflict_inputs.get(k) == v for k, v in reply.items()
                )
            ):
                return task
            if (
                task.status == "completed"
                and task.response is not None
                and all(
                    key in task.response and task.response[key] == value
                    for key, value in reply.items()
                )
            ):
                return task
            if (
                task.status != "pending"
                or run.status != "waiting"
                or run.revision != task.run_revision
                or run.job_id is None
            ):
                fail_conflict("Human task is no longer waiting")
            await self._check_references(actor_id, task, reply)
            original = await self._ports.jobs.get(run.job_id)
            if retry:
                resumed = run.checkpoint.model_copy(
                    update={
                        "status": "running",
                        "conflict_inputs": {**run.checkpoint.conflict_inputs, **reply},
                    }
                )
                updated = await self._ports.runs.checkpoint(run, resumed)
                await self._ports.scheduler.enqueue(updated, original.context)
                return task
            resumed = advance(
                run.checkpoint.model_copy(update={"status": "running"}),
                EffectResult(output=reply),
            )
            with actor_context(actor_id):
                await self._ports.tasks.complete(task.id, reply)
                completed = await self._ports.tasks.get(task.id)
                if task.spec.delivery == "task":
                    await self._ports.task_records.finish(completed)
                self._ports.recorder.action(
                    "workflow.human_completed",
                    "WorkflowRun",
                    run.id,
                    {"taskId": str(task.id), "nodeId": current_node(run.checkpoint).id},
                )
            # Answering grants no execution privilege: retain the initiating actor.
            updated = await self._ports.runs.checkpoint(run, resumed, reply)
            if resumed.status == "running":
                await self._ports.scheduler.enqueue(updated, original.context)
            return completed

        return await self._ports.uow.execute(operation)

    async def _check_references(
        self, actor_id: UUID, task: HumanTask, reply: dict[str, JsonValue]
    ) -> None:
        selected = {
            ref
            for field in task.spec.fields
            for ref in field.selected_references(reply.get(field.key))
        }
        records: dict[str, list[UUID]] = {}
        for object_key, record_id in sorted(selected):
            records.setdefault(object_key, []).append(record_id)
        for object_key, ids in records.items():
            await self._ports.queries.get_many(actor_id, object_key, tuple(ids))


def source_ids(run: WorkflowRun) -> tuple[UUID, ...]:
    inputs = run.checkpoint.inputs
    record_ids = inputs.get("recordIds")
    single = inputs.get("recordId")
    raw_ids = record_ids if isinstance(record_ids, list) else [single]
    selected: list[UUID] = []
    for raw in raw_ids[:MAX_PAGE]:
        if isinstance(raw, str):
            try:
                selected.append(UUID(raw))
            except ValueError:
                continue
    return tuple(selected)
