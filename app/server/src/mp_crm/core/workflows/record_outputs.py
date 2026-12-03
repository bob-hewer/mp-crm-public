"""Authorized workflow snapshots contain complete relation identities."""

from collections.abc import Iterable
from dataclasses import replace
from itertools import batched
from uuid import UUID

from pydantic import JsonValue, TypeAdapter

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_event_visibility import (
    DeletedVisibility,
    require_deleted_visibility,
)
from mp_crm.core.access.relation_values import AuthorizedRelationValues
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.workflows.definition import Graph, references
from mp_crm.core.workflows.output_codec import encode_output
from mp_crm.core.workflows.reference_types import field_type
from mp_crm.core.workflows.related_paths import related_paths, terminal_types
from mp_crm.core.workflows.value_types import ARRAY_ELEMENTS
from mp_crm.records.field_catalogue import ENVELOPE_KEYS, readable_fields
from mp_crm.records.models import RecordResult
from mp_crm.records.reader import RecordReader
from mp_crm.records.serialization import record_payload

JSON_OBJECT: TypeAdapter[dict[str, JsonValue]] = TypeAdapter(dict[str, JsonValue])


class WorkflowRecordOutputs:
    def __init__(
        self,
        authorization: RecordAuthorization,
        relations: AuthorizedRelationValues,
        reader: RecordReader,
    ) -> None:
        self._authorization = authorization
        self._relations = relations
        self._reader = reader

    async def related(
        self,
        actor: UUID,
        graph: Graph,
        records: Iterable[JsonValue],
        *,
        frozen: dict[str, JsonValue] | None = None,
    ) -> None:
        requested = {tuple(path.rsplit(".", 2)[-2:]) for path in related_paths(graph)}
        if not requested:
            return
        objects: dict[str, list[dict[str, JsonValue]]] = {}
        for record in records:
            if isinstance(record, dict) and isinstance(
                key := record.get("objectKey"), str
            ):
                objects.setdefault(key, []).append(record)
        for key, rows in objects.items():
            source = await self._authorization.resolve(actor, key, reference=True)
            for field in readable_fields(source.definition):
                terminals = {
                    terminal for base, terminal in requested if base == field.key
                }
                if (
                    not terminals
                    or field.type not in {"relation", "relation_many"}
                    or not field.api_read
                    or field.archived
                    or not source.field_readable(field.key)
                ):
                    continue
                relation = field_type(source, field.key)
                if len(relation.objects) != 1 or relation.polymorphic:
                    continue
                target_key = relation.objects[0]
                target = await self._authorization.resolve(
                    actor, target_key, reference=True
                )
                terminals.intersection_update(
                    name
                    for name, value in terminal_types(target).items()
                    if not relation.many or value.kind not in ARRAY_ELEMENTS
                )
                if not terminals:
                    continue
                await self._related_values(
                    target, field.key, terminals, rows, frozen, many=relation.many
                )

    async def _related_values(  # noqa: PLR0913 - resolved relation projection and captured records
        self,
        target: RecordDecision,
        field_key: str,
        terminals: set[str],
        rows: list[dict[str, JsonValue]],
        frozen: dict[str, JsonValue] | None,
        *,
        many: bool,
    ) -> None:
        destinations: list[tuple[dict[str, JsonValue], tuple[UUID, ...]]] = []
        for row in rows:
            values = row.get("values")
            if not isinstance(values, dict) or field_key not in values:
                continue
            raw = values[field_key]
            ids = tuple(
                UUID(str(item))
                for item in (raw if isinstance(raw, list) else [raw])
                if item is not None
            )
            destinations.append((values, ids))
        found: dict[UUID, dict[str, JsonValue]] = {}
        for group in batched(
            dict.fromkeys(item for _, ids in destinations for item in ids),
            100,
            strict=False,
        ):
            selected = await self._reader.list(
                target.definition.key,
                len(group),
                0,
                selection=replace(target.selection("read"), record_ids=group),
                projection=target.read_projection(),
            )
            for entry in selected:
                found[entry.id] = JSON_OBJECT.validate_python(
                    record_payload(target.public_record(entry))
                )
        for values, ids in destinations:
            for terminal in terminals:
                path = field_key + "." + terminal
                if frozen is not None:
                    if path in frozen and all(item in found for item in ids):
                        values[path] = frozen[path]
                    continue
                items = [
                    _terminal(found[item], terminal) for item in ids if item in found
                ]
                values[path] = items if many else next(iter(items), None)

    async def event_input(
        self, actor: UUID, object_key: str, snapshot: dict[str, JsonValue], graph: Graph
    ) -> dict[str, JsonValue]:
        projected = await self.captured(actor, object_key, snapshot)
        frozen = snapshot.get("values")
        if isinstance(frozen, dict):
            await self.related(actor, graph, [projected], frozen=frozen)
        return projected

    async def current(
        self,
        actor: UUID,
        object_key: str,
        record_id: UUID,
        fields: frozenset[str] | None = None,
        *,
        deleted_visibility: tuple[DeletedVisibility, ...] | None = None,
    ) -> dict[str, JsonValue]:
        decision = await self._authorization.resolve(actor, object_key)
        decision.require("read")
        selection = decision.selection("read")
        if deleted_visibility is not None:
            require_deleted_visibility(
                decision, object_key, record_id, deleted_visibility
            )
            # Use only the already-proven, still-present trash row. There is no
            # active-row fallback or permission to query another identity.
            selection = replace(selection, visibility=(), trashed_only=True)
        record = await self._reader.get(
            object_key,
            record_id,
            selection=selection,
            projection=decision.read_projection(),
        )
        return await self.captured(
            actor,
            object_key,
            JSON_OBJECT.validate_python(record_payload(decision.public_record(record))),
            hydrate=True,
            fields=fields,
            deleted_visibility=deleted_visibility,
        )

    async def projected(
        self, actor: UUID, record: RecordResult, fields: frozenset[str] | None = None
    ) -> dict[str, JsonValue]:
        return await self.captured(
            actor,
            record.object_key,
            JSON_OBJECT.validate_python(record_payload(record)),
            hydrate=record.deleted_at is None,
            fields=fields,
        )

    async def captured(  # noqa: PLR0913 - projection options and private retention proof
        self,
        actor: UUID,
        object_key: str,
        snapshot: dict[str, JsonValue],
        *,
        hydrate: bool = False,
        fields: frozenset[str] | None = None,
        deleted_visibility: tuple[DeletedVisibility, ...] | None = None,
    ) -> dict[str, JsonValue]:
        """Project frozen scalars; relation reads occur only at capture."""
        decision = await self._authorization.resolve(actor, object_key, reference=True)
        decision.require("read")
        readable = {
            field.key: field
            for field in readable_fields(decision.definition)
            if not field.archived
            and field.api_read
            and decision.field_readable(field.key)
            and (fields is None or field.key in fields)
        }
        original = snapshot.get("values")
        if not isinstance(original, dict):
            message = "A record snapshot requires its value envelope"
            raise ExecutionValidationError(message)
        values = {key: value for key, value in original.items() if key in readable}
        payload = {
            key: value
            for key, value in snapshot.items()
            if key not in ENVELOPE_KEYS or key in readable
        }
        payload["values"] = values
        payload.pop("relationPreviews", None)
        if hydrate:
            record_id = UUID(str(payload["id"]))
            for field in readable.values():
                if field.type not in {"relation", "relation_many"}:
                    continue
                try:
                    value = await self._relations.field_value(
                        actor,
                        object_key,
                        record_id,
                        field.key,
                        trash=snapshot.get("deletedAt") is not None,
                        deleted_visibility=deleted_visibility,
                    )
                except AccessDeniedError:
                    # Do not fail an unrelated scalar mapping or fabricate null.
                    # Explicitly consuming an unavailable relation still fails.
                    values.pop(field.key, None)
                    continue
                values[field.key] = JSON_OBJECT.validate_python({"value": value})[
                    "value"
                ]
                encode_output(payload)
        encode_output(payload)
        return payload


def _terminal(data: dict[str, JsonValue], key: str) -> JsonValue:
    if key in data:
        return data[key]
    values = data.get("values")
    return values.get(key) if isinstance(values, dict) else None


def trigger_record_fields(graph: Graph) -> frozenset[str] | None:
    """Capture only consumed event fields; a whole-record reference opts into all."""
    fields: set[str] = set()
    for node in graph.nodes:
        for path in references(node.config):
            roots = ("input.record", f"steps.{graph.start().id}.record")
            if path == "trigger" or path in roots:
                return None
            if path.startswith("trigger."):
                fields.add(path.split(".")[1])
            for root in roots:
                if path.startswith(root + "."):
                    suffix = path[len(root) + 1 :].split(".")
                    if suffix == ["values"]:
                        return None
                    fields.add(suffix[1] if suffix[0] == "values" else suffix[0])
        if node.body is not None:
            nested = trigger_record_fields(node.body)
            if nested is None:
                return None
            fields.update(nested)
    return frozenset(fields)
