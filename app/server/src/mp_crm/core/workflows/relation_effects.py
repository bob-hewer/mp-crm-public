"""Relations use the shared assignment/relate policy, including inverse writes."""

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, JsonValue
from pydantic.alias_generators import to_camel

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.relations.models import RecordReference


class RelationStep(BaseModel):
    model_config = ConfigDict(extra="forbid", alias_generator=to_camel)
    object_key: str
    record_id: UUID
    expected_version: int | None = Field(default=None, ge=1, strict=True)
    relation_key: str
    source_object: str | None = None
    reverse: bool = False
    target_object: str
    target_id: UUID
    operation: Literal["link", "set"] = "link"


class WorkflowRelationEffects:
    def __init__(
        self,
        relations: AuthorizedRelations,
        authorization: RecordAuthorization,
        queries: AuthorizedRecordQueries,
    ) -> None:
        self._queries = queries
        self._relations = relations
        self._authorization = authorization

    async def execute(
        self, actor_id: UUID, kind: str, arguments: dict[str, JsonValue]
    ) -> JsonValue:
        command = RelationStep.model_validate(arguments)
        source = command.source_object or command.object_key
        decision = await self._authorization.resolve(actor_id, source, reference=True)
        expected_version = command.expected_version
        if expected_version is None:
            current = await self._queries.get(
                actor_id, command.object_key, command.record_id
            )
            expected_version = current.version
        change = await self._relations.mutate(
            actor_id,
            RelationRequest(
                RelationAddress(
                    source,
                    command.relation_key,
                    RecordReference(command.object_key, command.record_id),
                    reverse=command.reverse,
                ),
                expected_version,
                decision.model_revision,
                "unlink" if kind == "unrelate" else command.operation,
                RecordReference(command.target_object, command.target_id),
            ),
        )
        # Assignment can remove read access; preserve the public relation response.
        return {
            "id": str(change.anchor.id),
            "objectKey": change.anchor.object_key,
            "version": change.anchor.version,
            "changed": change.changed,
        }
