"""Workflow records always use the public authorized application boundaries."""

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, JsonValue, TypeAdapter
from pydantic.alias_generators import to_camel

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.models import RecordQuery
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_requests import (
    RecordCreate,
    RecordPatch,
    RecordVersionChange,
)
from mp_crm.core.workflows.definition import Graph
from mp_crm.core.workflows.filter_values import normalize_filters
from mp_crm.core.workflows.i_human_repository import IWorkflowHumanRepository
from mp_crm.core.workflows.output_codec import encode_output
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.core.workflows.task_moves import WorkflowBoardMove
from mp_crm.records.errors import fail_value
from mp_crm.records.models import RecordResult

JSON_VALUE: TypeAdapter[JsonValue] = TypeAdapter(JsonValue)


class RecordStep(BaseModel):
    model_config = ConfigDict(extra="forbid", alias_generator=to_camel)
    object_key: str = Field(pattern=r"^[A-Z][A-Za-z0-9]{0,62}$")
    record_id: UUID | None = None
    expected_version: int | None = Field(default=None, ge=1, strict=True)
    values: dict[str, JsonValue] = Field(default_factory=dict)
    crm_object: str | None = Field(default=None, pattern=r"^[A-Z][A-Za-z0-9]{0,62}$")
    time_zone: str = Field(default="UTC", min_length=1, max_length=100)
    task_transition: WorkflowBoardMove | None = None
    filters: list[JsonValue] | None = None
    limit: int = Field(default=100, ge=1, le=500, strict=True)
    offset: int = Field(default=0, ge=0, strict=True)
    sort_field: str | None = None
    sort_direction: Literal["asc", "desc"] = "asc"


class WorkflowRecordEffects:
    def __init__(
        self,
        commands: AuthorizedRecordCommands,
        queries: AuthorizedRecordQueries,
        authorization: RecordAuthorization,
        waits: IWorkflowHumanRepository,
        outputs: WorkflowRecordOutputs,
    ) -> None:
        self._waits = waits
        self._commands = commands
        self._queries = queries
        self._authorization = authorization
        self._outputs = outputs

    async def related_output(
        self, actor: UUID, graph: Graph, output: JsonValue
    ) -> None:
        if isinstance(output, dict):
            items = output.get("items")
            await self._outputs.related(
                actor, graph, items if isinstance(items, list) else [output]
            )

    async def loop_records(
        self,
        actor: UUID,
        object_key: str,
        items: tuple[JsonValue, ...],
        fields: frozenset[str] | None,
        graph: Graph,
    ) -> dict[str, JsonValue]:
        try:
            ids = tuple(dict.fromkeys(UUID(str(item)) for item in items))
        except ValueError:
            fail_value("Loop record must be a CRM record identifier")
        rows = await self._queries.get_many(actor, object_key, ids)
        result: dict[str, JsonValue] = {
            str(row.id): await self._outputs.projected(actor, row, fields)
            for row in rows
        }
        await self._outputs.related(actor, graph, result.values())
        return result

    async def execute(
        self,
        actor_id: UUID,
        kind: str,
        arguments: dict[str, JsonValue],
        *,
        single_record: bool = False,
    ) -> JsonValue:
        result = await self._execute(
            actor_id, kind, arguments, single_record=single_record
        )
        encode_output(result)
        return result

    async def _execute(
        self,
        actor_id: UUID,
        kind: str,
        arguments: dict[str, JsonValue],
        *,
        single_record: bool,
    ) -> JsonValue:
        command = RecordStep.model_validate(arguments)
        if kind == "read":
            # Resolution must not widen an authored single-record lookup.
            if single_record and command.record_id is None:
                fail_value("Single-record read requires a record ID")
            if command.record_id is not None:
                record = await self._queries.get(
                    actor_id, command.object_key, command.record_id
                )
                [item] = await self._read_context(
                    actor_id, command.object_key, (record,)
                )
                return JSON_VALUE.validate_python(item)
            return await self._read_page(actor_id, command)
        decision = await self._authorization.resolve(actor_id, command.object_key)
        values: dict[str, object] = dict(command.values)
        if kind == "create":
            record = await self._commands.create(
                actor_id,
                command.object_key,
                RecordCreate(
                    decision.model_revision,
                    values,
                    time_zone=command.time_zone,
                    crm_object=command.crm_object,
                ),
            )
            return await self._outputs.projected(actor_id, record)
        if command.record_id is None:
            fail_value("Update/delete nodes require a record")
        expected_version = command.expected_version
        if expected_version is None:
            current = await self._queries.get(
                actor_id, command.object_key, command.record_id, trash=kind == "restore"
            )
            expected_version = current.version
        if kind in {"update", "restore"}:
            record = (
                await self._commands.update(
                    actor_id,
                    command.object_key,
                    command.record_id,
                    RecordPatch(
                        expected_version,
                        decision.model_revision,
                        values,
                        time_zone=command.time_zone,
                    ),
                )
                if kind == "update"
                else await self._commands.restore(
                    actor_id,
                    command.object_key,
                    command.record_id,
                    RecordVersionChange(expected_version, decision.model_revision),
                )
            )
            return await self._outputs.projected(actor_id, record)
        if kind == "delete":
            await self._commands.delete(
                actor_id,
                command.object_key,
                command.record_id,
                RecordVersionChange(expected_version, decision.model_revision),
            )
            return {
                "objectKey": command.object_key,
                "id": str(command.record_id),
                "deleted": True,
            }
        return fail_value("Unsupported record node")

    async def _read_page(self, actor_id: UUID, command: RecordStep) -> JsonValue:
        # WorkerHost owns the fenced transaction for the entire step. Each page
        # joins it through the same authorized query boundary as ordinary reads.
        items: list[dict[str, object]] = []
        total = 0
        filters = command.filters
        if filters:
            decision = await self._authorization.resolve(
                actor_id, command.object_key, reference=True
            )
            filters = normalize_filters(filters, decision)
        while len(items) < command.limit:
            limit = min(100, command.limit - len(items))
            page = await self._queries.page(
                actor_id,
                command.object_key,
                RecordQuery(
                    limit=limit,
                    offset=command.offset + len(items),
                    filters=filters,
                    sort_field=command.sort_field,
                    sort_direction=command.sort_direction,
                ),
            )
            total = page.total
            items.extend(
                await self._read_context(actor_id, command.object_key, page.items)
            )
            if len(page.items) < limit or command.offset + len(items) >= total:
                break
        return JSON_VALUE.validate_python({"items": items, "total": total})

    async def _read_context(
        self, actor: UUID, object_key: str, rows: tuple[RecordResult, ...]
    ) -> list[dict[str, object]]:
        task = await self._authorization.resolve(actor, "Task", reference=True)
        counts = await self._waits.pending_counts(
            object_key, tuple(row.id for row in rows), task
        )
        return [
            {
                **await self._outputs.projected(actor, row),
                "workflowContext": {"pendingRequests": counts.get(row.id, 0)},
            }
            for row in rows
        ]
