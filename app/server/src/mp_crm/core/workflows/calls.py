"""Contracts for nested calls, including a durable frame for suspended children."""

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from pydantic import JsonValue

from uuid import UUID

from mp_crm.core.workflows.authority import require_publication_authority
from mp_crm.core.workflows.call_contracts import (
    check_target,
    input_fields,
    mapped_inputs,
    target_id,
)
from mp_crm.core.workflows.errors import invalid
from mp_crm.core.workflows.execution_models import WorkflowRun
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.machine import (
    MAX_TRANSITIONS,
    CallContext,
    Checkpoint,
    Frame,
    active_inputs,
    arguments,
)
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.core.workflows.value_validation import WorkflowValueValidation

MAX_CALL_DEPTH = 8


class WorkflowCalls:
    def __init__(
        self,
        repository: IWorkflowExecutionRepository,
        values: WorkflowValueValidation,
        outputs: WorkflowRecordOutputs,
    ) -> None:
        self._repository = repository
        self._values = values
        self._outputs = outputs

    async def enter(self, run: WorkflowRun) -> Checkpoint:
        state = run.checkpoint
        args = arguments(state)
        target = target_id(args)
        stack = [f.call for f in state.frames if f.call]
        if (
            target in {run.workflow_id, *(c.workflow_id for c in stack)}
            or len(stack) >= MAX_CALL_DEPTH
        ):
            invalid("Recursive workflow call or depth exceeded")
        if state.transitions >= MAX_TRANSITIONS:
            invalid("Workflow exceeded its transition budget")
        child = await self._repository.published(target)
        if not child.enabled:
            invalid("Called workflow is inactive")
        await require_publication_authority(self._repository, child, run.actor_id)
        trigger = child.definition.trigger
        if trigger.kind == "subworkflow":
            check_target(args, trigger, trigger)
            fields = input_fields(trigger)
            inputs = mapped_inputs(args.get("inputs", []), fields)
            for field in fields:
                if field.kind == "record" and field.object_key:
                    record = await self._outputs.current(
                        run.actor_id, field.object_key, UUID(str(inputs[field.name]))
                    )
                    await self._outputs.related(
                        run.actor_id, child.definition.graph, [record]
                    )
                    inputs[field.name] = record
        else:
            owner = await self._repository.version(
                stack[-1].version_id if stack else run.version_id
            )
            check_target(args, owner.definition.trigger, trigger)
            inputs = active_inputs(state)
        bindings: dict[str, JsonValue] = {}
        conditions = await self._values.validate(
            run.actor_id, child.definition, published=True, bindings=bindings
        )
        parent = state.frames[-1]
        path = (*parent.graph_path, parent.node_id)
        prefix = "/".join(path) + "/"
        frame = Frame(
            graph=child.definition.graph,
            graph_path=path,
            node_id=child.definition.graph.start().id,
            call=CallContext(workflow_id=target, version_id=child.id, inputs=inputs),
        )
        return state.model_copy(
            update={
                "frames": (*state.frames, frame),
                "transitions": state.transitions + 1,
                "value_bindings": {
                    **{
                        k: v
                        for k, v in state.value_bindings.items()
                        if not k.startswith(prefix)
                    },
                    **{prefix + k: v for k, v in bindings.items()},
                },
                "condition_types": {
                    **{
                        k: v
                        for k, v in state.condition_types.items()
                        if not k.startswith(prefix)
                    },
                    **{prefix + k: v for k, v in conditions.items()},
                },
            }
        )
