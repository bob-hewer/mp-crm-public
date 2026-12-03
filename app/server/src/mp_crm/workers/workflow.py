"""Execute local workflow transitions within a single fenced transaction."""

from dataclasses import dataclass, replace
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, JsonValue, ValidationError

from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.i_job_handler import JobRecordScope
from mp_crm.core.workflows.authority import require_run_authority
from mp_crm.core.workflows.calls import WorkflowCalls
from mp_crm.core.workflows.definition import Node
from mp_crm.core.workflows.errors import WorkflowConfigurationError
from mp_crm.core.workflows.execution_models import (
    WORKFLOW_HANDLER,
    CompletedTransition,
    WorkflowRun,
)
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.machine import (
    Checkpoint,
    EffectResult,
    advance_with_output,
    arguments,
    current_node,
)
from mp_crm.core.workflows.record_effects import RecordStep, WorkflowRecordEffects
from mp_crm.core.workflows.relation_effects import WorkflowRelationEffects
from mp_crm.core.workflows.scheduler import WorkflowStepScheduler
from mp_crm.core.workflows.task_effects import WorkflowTaskEffects
from mp_crm.core.workflows.task_moves import WorkflowTaskConflict
from mp_crm.core.workflows.validation_errors import WorkflowStepError, settings_errors
from mp_crm.records.errors import RecordError


class StepPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    run_id: UUID = Field(alias="runId")
    revision: int = Field(ge=1, strict=True)


@dataclass(frozen=True)
class WorkflowStepPorts:
    repository: IWorkflowExecutionRepository
    effects: WorkflowRecordEffects
    scheduler: WorkflowStepScheduler
    recorder: IChangeRecorder
    relations: WorkflowRelationEffects
    human_tasks: WorkflowHumanTasks
    tasks: WorkflowTaskEffects
    calls: WorkflowCalls


def _atomic_graph(run: WorkflowRun) -> bool:
    nodes = run.checkpoint.frames[-1].graph.nodes
    writes = {"create", "update", "delete", "restore", "relate", "unrelate"}
    return (
        bool(run.checkpoint.inputs.get("recordIds"))
        or len(run.checkpoint.frames) > 1
        or any(node.kind in {"foreach", "call"} for node in nodes)
        or sum(node.kind in writes for node in nodes) > 1
    )


def _internal(run: WorkflowRun) -> bool:
    node = current_node(run.checkpoint)
    if node.kind in {"http", "approval", "form"}:
        return False
    return node.kind != "update" or arguments(run.checkpoint).get("objectKey") != "Task"


def _opens_inline_form(run: WorkflowRun) -> bool:
    frame = run.checkpoint.frames[-1]
    if run.checkpoint.transitions or current_node(run.checkpoint).kind != "trigger":
        return False
    next_id = frame.graph.successor(frame.node_id)
    if next_id is None:
        return False
    node = frame.graph.node(next_id)
    return node.kind == "form" and node.config.get("delivery") == "inline"


def _node_scope(node: Node) -> JobRecordScope:
    if node.kind == "call" or node.config.get("taskTransition") is not None:
        return JobRecordScope(None)
    if node.kind not in {
        "create",
        "read",
        "update",
        "delete",
        "restore",
        "relate",
        "unrelate",
    }:
        return JobRecordScope(frozenset(), read=True)
    keys = [node.config.get("objectKey")]
    keys.extend(
        node.config[k] for k in ("sourceObject", "targetObject") if k in node.config
    )
    if any(not isinstance(key, str) for key in keys) or (
        node.kind == "update" and "Task" in keys
    ):
        return JobRecordScope(None)
    return JobRecordScope(frozenset(str(key) for key in keys), read=node.kind == "read")


def _segment_scope(run: WorkflowRun) -> JobRecordScope:
    # Loop frames may return to their parents in this transaction. Calls
    # resolve another publication at runtime, so their closure is unknown here.
    graphs = [frame.graph for frame in run.checkpoint.frames]
    roots = {
        str(binding["loopObject"])
        for binding in run.checkpoint.value_bindings.values()
        if isinstance(binding, dict) and isinstance(binding.get("loopObject"), str)
    }
    reads_only = True
    while graphs:
        for node in graphs.pop().nodes:
            if node.body:
                graphs.append(node.body)
            scope = _node_scope(node)
            if scope.roots is None:
                return scope
            roots.update(scope.roots)
            reads_only = reads_only and scope.read
    return JobRecordScope(frozenset(roots), read=reads_only)


class WorkflowStepHandler:
    key = WORKFLOW_HANDLER

    def __init__(self, ports: WorkflowStepPorts) -> None:
        self._repository = ports.repository
        self._effects = ports.effects
        self._scheduler = ports.scheduler
        self._recorder = ports.recorder
        self._relations = ports.relations
        self._human_tasks = ports.human_tasks
        self._tasks = ports.tasks
        self._calls = ports.calls

    def validate(self, payload: dict[str, object]) -> dict[str, object]:
        try:
            parsed = StepPayload.model_validate(payload)
        except ValidationError:
            raise ExecutionValidationError from None
        return {"runId": str(parsed.run_id), "revision": parsed.revision}

    async def record_scope(self, payload: dict[str, object]) -> JobRecordScope:
        parsed = StepPayload.model_validate(self.validate(payload))
        run = await self._repository.get(parsed.run_id)
        if run.revision != parsed.revision or run.checkpoint.status != "running":
            return JobRecordScope(None)
        node = current_node(run.checkpoint)
        if node.kind in {"approval", "form"} or _opens_inline_form(run):
            return JobRecordScope(frozenset({"Task", "User"}))
        if _atomic_graph(run):
            return _segment_scope(run)
        return _node_scope(node)

    async def execute(
        self, context: ExecutionContext, payload: dict[str, object]
    ) -> None:
        parsed = StepPayload.model_validate(self.validate(payload))
        run = await self._repository.get(parsed.run_id, lock=True)
        if (
            run.revision != parsed.revision
            or run.job_id != context.causation_id
            or run.actor_id != context.effective_user_id
            or run.checkpoint.status != "running"
        ):
            raise ExecutionValidationError
        workflow_context = replace(context, origin="workflow", suppress_automation=True)
        await require_run_authority(self._repository, run)
        with execution_context(workflow_context):
            node = current_node(run.checkpoint)
            try:
                if node.kind in {"approval", "form"}:
                    await self._human_tasks.suspend(run)
                    return
                cursor = run
                batch = _atomic_graph(run) and _internal(run)
                completed: list[CompletedTransition] = []
                while True:
                    node = current_node(cursor.checkpoint)
                    transition = await self._transition(cursor)
                    if transition is None:
                        return
                    checkpoint, output = transition
                    completed.append(
                        CompletedTransition(
                            node,
                            cursor.checkpoint.transitions,
                            tuple(
                                (frame.node_id, frame.index)
                                for frame in cursor.checkpoint.frames
                            ),
                            output,
                        )
                    )
                    cursor = replace(cursor, checkpoint=checkpoint)
                    if (
                        not batch
                        or checkpoint.status != "running"
                        or not _internal(cursor)
                    ):
                        break
                if len(completed) == 1:
                    updated = await self._repository.checkpoint(run, checkpoint, output)
                else:
                    updated = await self._repository.checkpoint(
                        run, checkpoint, completed[0].output, tuple(completed[1:])
                    )
                self._recorder.action(
                    "workflow.step_completed"
                    if len(completed) == 1
                    else "workflow.batch_completed",
                    "WorkflowRun",
                    run.id,
                    {
                        "nodeId": node.id,
                        "transition": checkpoint.transitions,
                        "completedSteps": len(completed),
                    },
                )
                if _opens_inline_form(run) and run.job_id is not None:
                    # The trigger and its first interactive prompt share one authorized
                    # worker attempt. Keep both history entries and the resume context.
                    await self._repository.attach_job(updated, run.job_id)
                    await self._human_tasks.suspend(replace(updated, job_id=run.job_id))
                elif checkpoint.status == "running":
                    await self._scheduler.enqueue(updated, workflow_context)
                else:
                    self._recorder.action(
                        "workflow.succeeded",
                        "WorkflowRun",
                        run.id,
                        {"versionId": str(run.version_id)},
                    )
            except (
                RecordError,
                ValidationError,
                ExecutionValidationError,
                WorkflowConfigurationError,
            ) as error:
                message = (
                    "; ".join(settings_errors(error))
                    if isinstance(error, ValidationError)
                    else str(error)
                )
                raise WorkflowStepError(node, error, message) from None

    async def _transition(
        self, run: WorkflowRun
    ) -> tuple[Checkpoint, JsonValue] | None:
        node = current_node(run.checkpoint)
        if node.kind == "call":
            return await self._calls.enter(run), None
        effect = None
        if node.kind == "update":
            effect = await self._update_task_or_record(run)
            if effect is None:
                return None
        elif node.kind in {"create", "read", "delete", "restore"}:
            effect = EffectResult(
                output=await self._effects.execute(
                    run.actor_id,
                    node.kind,
                    arguments(run.checkpoint),
                    single_record=node.kind == "read"
                    and bool(node.config.get("recordId")),
                )
            )
        elif node.kind in {"relate", "unrelate"}:
            effect = EffectResult(
                output=await self._relations.execute(
                    run.actor_id, node.kind, arguments(run.checkpoint)
                )
            )
        if effect is not None and node.kind in {"create", "read", "update", "restore"}:
            await self._effects.related_output(
                run.actor_id, run.checkpoint.frames[-1].graph, effect.output
            )
        next_state, output = advance_with_output(
            run.checkpoint.model_copy(
                update={"conflict_task_id": None, "conflict_inputs": {}}
            ),
            effect,
        )
        if node.kind == "foreach" and len(next_state.frames) > len(
            run.checkpoint.frames
        ):
            child = next_state.frames[-1]
            binding = run.checkpoint.value_bindings.get("/".join(child.graph_path))
            if isinstance(binding, dict) and isinstance(
                object_key := binding.get("loopObject"), str
            ):
                fields = binding.get("loopFields")
                records = await self._effects.loop_records(
                    run.actor_id,
                    object_key,
                    child.items,
                    frozenset(str(item) for item in fields)
                    if isinstance(fields, list)
                    else None,
                    child.graph,
                )
                next_state = next_state.model_copy(
                    update={
                        "frames": (
                            *next_state.frames[:-1],
                            child.model_copy(update={"records": records}),
                        )
                    }
                )
        return next_state, output

    async def _update_task_or_record(self, run: WorkflowRun) -> EffectResult | None:
        args = arguments(run.checkpoint)
        if args.get("objectKey") == "Task":
            return await self._update_task(run, RecordStep.model_validate(args))
        return EffectResult(
            output=await self._effects.execute(run.actor_id, "update", args)
        )

    async def _update_task(
        self, run: WorkflowRun, step: RecordStep
    ) -> EffectResult | None:
        result = await self._tasks.execute(
            run.actor_id,
            step,
            run.checkpoint.conflict_inputs,
            f"schedule:{run.id}:{run.checkpoint.transitions}",
        )
        if isinstance(result, WorkflowTaskConflict):
            await self._human_tasks.suspend_conflict(run, result.spec)
            return None
        await self._human_tasks.finish_conflict(run)
        return EffectResult(output=result)
