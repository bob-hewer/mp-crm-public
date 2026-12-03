"""Coordinate ordinary Task commands without committing a partial human wait."""

from uuid import UUID

from pydantic import JsonValue

from mp_crm.core.workflows.record_effects import (
    JSON_VALUE,
    RecordStep,
    WorkflowRecordEffects,
)
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.core.workflows.task_moves import WorkflowTaskConflict, WorkflowTaskMoves
from mp_crm.core.workflows.task_rescheduling import WorkflowTaskSchedules
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.task_deadline import SCHEDULE_FIELDS


class WorkflowTaskEffects:
    def __init__(
        self,
        moves: WorkflowTaskMoves,
        schedules: WorkflowTaskSchedules,
        effects: WorkflowRecordEffects,
        outputs: WorkflowRecordOutputs,
    ) -> None:
        self.moves, self.schedules, self.effects = moves, schedules, effects
        self.outputs = outputs

    async def execute(
        self,
        actor: UUID,
        step: RecordStep,
        reply: dict[str, JsonValue],
        operation_key: str,
    ) -> JsonValue | WorkflowTaskConflict:
        if step.object_key != "Task" or step.record_id is None:
            fail_value("A workflow task update requires a task")
        scheduled = bool(step.values.keys() & SCHEDULE_FIELDS)
        move = step.task_transition
        if move is None:
            if scheduled:
                return await self.schedules.execute(actor, step, reply, operation_key)
            return await self.effects.execute(
                actor, "update", step.model_dump(mode="json", by_alias=True)
            )

        # Both preparations use the canonical policies. They retain their locks
        # in the worker's transaction and return before any domain mutation.
        schedule = None
        if scheduled:
            schedule_step = step.model_copy(
                update={
                    "values": {
                        k: v for k, v in step.values.items() if k in SCHEDULE_FIELDS
                    },
                }
            )
            schedule = await self.schedules.prepare(actor, schedule_step, reply)
            if isinstance(schedule, WorkflowTaskConflict):
                return schedule
        deferred = {
            k: v
            for k, v in step.values.items()
            if k in {"lists", "contexts", "completed", "workflowStatus"}
            or (k == "assignee" and v is None)
            or move.board_id is None
        }
        inputs = {k: v for k, v in step.values.items() if k not in deferred}
        prepared = await self.moves.execute(
            actor,
            step.record_id,
            move,
            inputs,
            reply,
            time_zone=step.time_zone,
            expected_version=step.expected_version,
            preview=True,
        )
        if isinstance(prepared, WorkflowTaskConflict):
            return prepared

        if schedule is not None:
            await self.schedules.apply(actor, schedule, operation_key)
            inputs = {k: v for k, v in inputs.items() if k not in SCHEDULE_FIELDS}
            deferred = {k: v for k, v in deferred.items() if k not in SCHEDULE_FIELDS}
        moved = await self.moves.execute(
            actor,
            step.record_id,
            move,
            inputs,
            reply,
            time_zone=step.time_zone,
            expected_version=None if scheduled else step.expected_version,
        )
        if isinstance(moved, WorkflowTaskConflict):
            # Never turn an already-mutating operation into a committed wait.
            # An unexpected new requirement rolls back this whole worker step.
            fail_conflict("The task changed after workflow preparation; retry the step")
        if deferred:
            remaining = step.model_copy(
                update={
                    "expected_version": moved.version,
                    "task_transition": None,
                    "values": deferred,
                }
            )
            return await self.effects.execute(
                actor, "update", remaining.model_dump(mode="json", by_alias=True)
            )
        return JSON_VALUE.validate_python(await self.outputs.projected(actor, moved))
