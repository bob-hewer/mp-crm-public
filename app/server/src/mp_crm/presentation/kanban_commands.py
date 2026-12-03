"""Explicit kanban domain commands: ordinary status write plus atomic ordering."""

import hashlib
from dataclasses import dataclass, replace
from typing import cast
from uuid import UUID

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import current_context
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.i_command_replay_repository import ICommandReplayRepository
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.identity.validation import validate_version
from mp_crm.presentation.access import PresentationAccess
from mp_crm.presentation.i_order_repository import IOrderRepository
from mp_crm.presentation.kanban_order import plan_move
from mp_crm.presentation.requests import KanbanMove
from mp_crm.presentation.specs import KanbanSpec
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.models import RecordResult

MAX_IDEMPOTENCY_KEY_LENGTH = 128


@dataclass(frozen=True, slots=True)
class KanbanMutationPorts:
    commands: AuthorizedRecordCommands
    scope: RecordScope
    order: IOrderRepository
    journal: IChangeRecorder
    replays: ICommandReplayRepository


@dataclass(frozen=True, slots=True)
class _MoveContext:
    decision: RecordDecision
    spec: KanbanSpec
    key: str
    request_hash: str


class KanbanCommands:
    def __init__(
        self, uow: IUnitOfWork, access: PresentationAccess, ports: KanbanMutationPorts
    ) -> None:
        self._uow = uow
        self._access = access
        self._ports = ports

    async def create(
        self,
        actor_id: UUID,
        object_key: str,
        option: str,
        command: RecordCreate,
    ) -> RecordResult:
        async def operation() -> RecordResult:
            values = command.values
            decision, ui = await self._access.resolve(actor_id, object_key, "kanban")
            require_model_revision(decision, command.model_revision)
            spec = ui.kanban
            if spec is None:
                fail_value("Kanban is disabled")
            field = decision.definition.field(spec.status_field)
            if field.effective_editability != "editable":
                fail_value("Kanban status is not editable by this presentation")
            keys = {
                item["key"]
                for item in cast("list[dict[str, object]]", field.config["options"])
            }
            pipeline = await self._access.pipeline_creation(decision, spec.status_field)
            models = (
                tuple(
                    model
                    for model in pipeline.pipelines
                    if model.active and model.start.key == option
                )
                if pipeline is not None
                else ()
            )
            if (
                option not in keys
                or (spec.create_in and option not in spec.create_in)
                or (pipeline is not None and not models)
            ):
                fail_value("Creation is not enabled in this kanban column")
            if spec.status_field in values and values[spec.status_field] != option:
                fail_value("Card status differs from its creation column")
            if pipeline is not None and pipeline.pipeline_field not in values:
                selected = next(
                    (model for model in models if model.is_default), next(iter(models))
                )
                values = values | {pipeline.pipeline_field: str(selected.id)}
            return await self._ports.commands.create(
                actor_id,
                object_key,
                replace(command, values=values | {spec.status_field: option}),
            )

        return await self._uow.execute(operation)

    async def move(
        self, actor_id: UUID, object_key: str, change: KanbanMove
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            context = await self._prepare_move(actor_id, object_key, change)
            replay = await self._replay(actor_id, context)
            if replay is not None:
                return replay
            return await self._apply_move(actor_id, object_key, change, context)

        return await self._uow.execute(operation)

    async def _prepare_move(
        self, actor_id: UUID, object_key: str, change: KanbanMove
    ) -> _MoveContext:
        validate_version(change.expected_version)
        decision, ui = await self._access.resolve(actor_id, object_key, "kanban")
        require_model_revision(decision, change.model_revision)
        spec = ui.kanban
        if spec is None:
            fail_value("Kanban is disabled")
        field = decision.definition.field(spec.status_field)
        keys = {
            item["key"]
            for item in cast("list[dict[str, object]]", field.config["options"])
        }
        if change.option not in keys:
            fail_value("Drop target must be a current enum option")
        if field.effective_editability != "editable":
            fail_value("Kanban status is not editable by this presentation")
        decision.validate_values({spec.status_field: change.option}, "update")
        if spec.status_field in change.transition_inputs:
            fail_value("Transition inputs cannot override the target stage")
        decision.validate_values(change.transition_inputs, "update")
        key = change.idempotency_key.strip()
        if (
            not 1 <= len(key) <= MAX_IDEMPOTENCY_KEY_LENGTH
            or not key.isascii()
            or not key.isprintable()
        ):
            fail_value("Idempotency-Key must be 1 to 128 printable ASCII characters")
        return _MoveContext(
            decision,
            spec,
            key,
            self._move_hash(object_key, change, decision.policy.revision),
        )

    async def _replay(
        self, actor_id: UUID, context: _MoveContext
    ) -> dict[str, object] | None:
        await self._ports.replays.lock(actor_id, "record.kanban-move", context.key)
        replay = await self._ports.replays.get(
            actor_id, "record.kanban-move", context.key
        )
        if replay is None:
            return None
        if replay[0] != context.request_hash:
            fail_conflict("Idempotency key was already used for another request")
        return replay[1]

    async def _apply_move(
        self,
        actor_id: UUID,
        object_key: str,
        change: KanbanMove,
        context: _MoveContext,
    ) -> dict[str, object]:
        decision, spec = context.decision, context.spec
        await self._ports.order.lock(decision.definition, spec.status_field)
        board_revision = await self._ports.order.board_revision(
            decision.definition, spec.status_field
        )
        if board_revision != change.expected_board_revision:
            fail_conflict("The Kanban board changed; refresh it and retry")
        current = await self._ports.scope.require(
            decision, change.record_id, "update", lock=True
        )
        if current.version != change.expected_version:
            fail_conflict("Card changed since it was read")
        if change.placement.record_id is not None:
            anchor = await self._ports.scope.require(
                decision, change.placement.record_id, "read"
            )
            if anchor.values.get(spec.status_field) != change.option:
                fail_conflict("Kanban anchor is no longer in the target column")
        order = await self._ports.order.column_order(
            decision.definition, spec.status_field, change.option
        )
        planned = plan_move(order, change.record_id, change.placement)
        if (
            current.values.get(spec.status_field) == change.option
            and planned == order
            and not change.transition_inputs
        ):
            return await self._unchanged_response(
                actor_id, change, context, current.version, board_revision
            )
        updated = await self._ports.commands.update(
            actor_id,
            object_key,
            change.record_id,
            RecordPatch(
                change.expected_version,
                change.model_revision,
                {**change.transition_inputs, spec.status_field: change.option},
            ),
        )
        await self._ports.order.replace(
            decision.definition, spec.status_field, change.option, planned
        )
        if updated.version == current.version:
            updated = await self._ports.order.advance_record(
                decision.definition,
                change.record_id,
                change.expected_version,
                actor_id,
            )
        next_board_revision = await self._ports.order.advance_board(
            decision.definition, spec.status_field, board_revision
        )
        self._record_order_change(object_key, change, spec)
        response: dict[str, object] = {
            "id": str(change.record_id),
            "version": updated.version,
            "modelRevision": change.model_revision,
            "boardRevision": next_board_revision,
            "changed": True,
        }
        await self._save_replay(actor_id, context.key, context.request_hash, response)
        return response

    async def _unchanged_response(
        self,
        actor_id: UUID,
        change: KanbanMove,
        context: _MoveContext,
        version: int,
        board_revision: int,
    ) -> dict[str, object]:
        response: dict[str, object] = {
            "id": str(change.record_id),
            "version": version,
            "modelRevision": change.model_revision,
            "boardRevision": board_revision,
            "changed": False,
        }
        await self._save_replay(actor_id, context.key, context.request_hash, response)
        return response

    def _record_order_change(
        self, object_key: str, change: KanbanMove, spec: KanbanSpec
    ) -> None:
        self._ports.journal.action(
            "record.order",
            object_key,
            change.record_id,
            {
                "view": "kanban",
                "field": spec.status_field,
                "option": change.option,
                "transitionInputs": change.transition_inputs,
                "placement": change.placement.kind,
                "anchorId": (
                    None
                    if change.placement.record_id is None
                    else str(change.placement.record_id)
                ),
            },
        )

    @staticmethod
    def _move_hash(object_key: str, change: KanbanMove, policy_revision: int) -> str:
        encoded = canonical_json(
            {
                "objectKey": object_key,
                "recordId": str(change.record_id),
                "expectedVersion": change.expected_version,
                "modelRevision": change.model_revision,
                "policyRevision": policy_revision,
                "execution": current_context().semantic_payload(),
                "expectedBoardRevision": change.expected_board_revision,
                "option": change.option,
                "transitionInputs": change.transition_inputs,
                "placement": {
                    "kind": change.placement.kind,
                    "recordId": (
                        None
                        if change.placement.record_id is None
                        else str(change.placement.record_id)
                    ),
                },
            }
        )
        return hashlib.sha256(encoded.encode()).hexdigest()

    async def _save_replay(
        self,
        actor_id: UUID,
        key: str,
        request_hash: str,
        response: dict[str, object],
    ) -> None:
        await self._ports.replays.save(
            actor_id,
            "record.kanban-move",
            key,
            request_hash,
            response,
        )
