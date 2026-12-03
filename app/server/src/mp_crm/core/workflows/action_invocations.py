"""Published record actions, always executed as the current caller."""

import hashlib
from dataclasses import dataclass
from typing import TYPE_CHECKING
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.errors import ExecutionHistoryExpiredError
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.execution_models import InvocationReceipt, WorkflowRun
from mp_crm.core.workflows.executions import validate_executable
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.core.workflows.run_starter import WorkflowRunStarter
from mp_crm.records.errors import fail_conflict, fail_value

if TYPE_CHECKING:
    from pydantic import JsonValue

MAX_KEY = 128
MAX_SELECTION = 500


@dataclass(frozen=True)
class ActionRequest:
    object_key: str
    record_ids: tuple[UUID, ...]
    key: str
    surface: str | None = None


@dataclass(frozen=True)
class WorkflowActionPorts:
    uow: IUnitOfWork
    authorization: RecordAuthorization
    queries: AuthorizedRecordQueries
    repository: IWorkflowExecutionRepository
    starter: WorkflowRunStarter
    outputs: WorkflowRecordOutputs


class WorkflowActions:
    def __init__(self, ports: WorkflowActionPorts) -> None:
        self._ports = ports

    async def list(
        self, actor: UUID, object_key: str, surface: str
    ) -> tuple[dict[str, object], ...]:
        async def operation() -> tuple[dict[str, object], ...]:
            decision = await self._ports.authorization.resolve(
                actor, object_key, reference=True
            )
            decision.require("read")
            if decision.definition.persistence != "physical":
                return ()
            return await self._ports.repository.published_actions(object_key, surface)

        return await self._ports.uow.execute(operation, read=True)

    async def invoke(
        self, actor: UUID, workflow_id: UUID, request: ActionRequest
    ) -> WorkflowRun | InvocationReceipt:
        object_key, record_ids, key, surface = (
            request.object_key,
            request.record_ids,
            request.key,
            request.surface,
        )
        if not 1 <= len(key) <= MAX_KEY or not key.isascii() or not key.isprintable():
            fail_value("Invalid action idempotency key")
        if len(record_ids) > MAX_SELECTION or len(set(record_ids)) != len(record_ids):
            fail_value("Invalid action selection")
        fingerprint = hashlib.sha256(
            canonical_json(
                {
                    "workflowId": str(workflow_id),
                    "actionObject": object_key,
                    "recordIds": [str(record_id) for record_id in record_ids],
                    "surface": surface,
                }
            ).encode()
        ).hexdigest()

        async def operation() -> WorkflowRun | InvocationReceipt:
            decision = await self._ports.authorization.resolve(actor, object_key)
            decision.require("read")
            replay = await self._ports.repository.replay_receipt(actor, key)
            if replay is not None:
                if replay.request_hash != fingerprint:
                    fail_conflict(
                        "Idempotency key was already used with different input"
                    )
                if replay.history_expired:
                    raise ExecutionHistoryExpiredError
                return replay
            version = await self._ports.repository.published(workflow_id)
            trigger = version.definition.trigger
            if (
                trigger.kind != "action"
                or not version.enabled
                or trigger.object_key != object_key
                or "action" not in trigger.config
            ):
                fail_value("Workflow is not an action for this object")
            action = Action.model_validate(trigger.config["action"])
            if (surface is None and action.mode == "button") or (
                surface is not None and not action.visible_at(surface)
            ):
                fail_value("Action is unavailable at this entry point")
            if (
                (action.scope == "object" and record_ids)
                or (action.scope == "record" and len(record_ids) != 1)
                or (action.scope == "selection" and not record_ids)
            ):
                fail_value("Action selection does not match its target")
            records: list[JsonValue] = [
                await self._ports.outputs.projected(actor, record)
                for record in await self._ports.queries.get_many(
                    actor, object_key, record_ids
                )
            ]
            await self._ports.outputs.related(actor, version.definition.graph, records)
            inputs: dict[str, JsonValue] = {
                "objectKey": object_key,
                "recordIds": [str(record_id) for record_id in record_ids],
                "recordId": str(record_ids[0]) if len(record_ids) == 1 else None,
                "records": records,
                "record": records[0] if len(records) == 1 else None,
            }
            validate_executable(version.definition.graph)
            return await self._ports.starter.start(
                actor, version, key, fingerprint, inputs
            )

        return await self._ports.uow.execute(operation)
