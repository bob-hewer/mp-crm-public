"""Read authorized relation identities without write services or journal recursion."""

from dataclasses import replace
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.record_event_visibility import (
    DeletedVisibility,
    require_deleted_visibility,
)
from mp_crm.core.access.relation_access import require_endpoint_read
from mp_crm.records.errors import fail_not_found, fail_value
from mp_crm.records.reader import RecordReader
from mp_crm.records.selection import RelatedTo
from mp_crm.relations.active_targets import active_targets
from mp_crm.relations.models import RecordReference, RelationEndpoint


async def related_identities(
    reader: RecordReader, source: RecordDecision, object_key: str, related: RelatedTo
) -> tuple[UUID, ...]:
    """Relation membership does not disclose protected target labels or fields."""
    source.require("read")
    if source.graph is None or not source.can_reference_module(object_key):
        return ()
    target = replace(source, definition=source.graph.definition(object_key))
    return await reader.identities(
        object_key,
        replace(
            target.selection("read") if object_key == "Tag" else target.selection(),
            related=related,
        ),
    )


class AuthorizedRelationValues:
    def __init__(
        self, authorization: RecordAuthorization, reader: RecordReader
    ) -> None:
        self._authorization = authorization
        self._reader = reader

    async def field_value(  # noqa: PLR0913 - anchor identity and private retention proof
        self,
        actor: UUID,
        object_key: str,
        record_id: UUID,
        field: str,
        *,
        trash: bool = False,
        deleted_visibility: tuple[DeletedVisibility, ...] | None = None,
    ) -> object:
        """Complete identities, after anchor row/field and target module checks."""
        decision = await self._authorization.resolve(actor, object_key, reference=True)
        decision.require("read")
        if decision.graph is None:
            return fail_value("Relation metadata is unavailable")
        relation = decision.graph.endpoint(object_key, field)
        reverse = not (
            relation.source.key == object_key and relation.spec.source_field == field
        )
        anchor = RecordReference(object_key, record_id)
        endpoint = RelationEndpoint(relation, anchor, reverse=reverse)
        require_endpoint_read(decision, endpoint)
        if trash and decision.definition.persistence != "physical":
            fail_value("Trash is only available for ordinary records")
        selection = replace(decision.selection("read"), trashed_only=trash)
        if deleted_visibility is not None:
            if not trash:
                fail_value("Retained event visibility requires a trashed anchor")
            require_deleted_visibility(
                decision, object_key, record_id, deleted_visibility
            )
            # A retention drain may have removed the ownership edge. The
            # originating journal proves this exact anchor, never arbitrary rows.
            selection = replace(selection, visibility=())
        visible = await self._reader.visible_ids(
            object_key,
            (record_id,),
            selection,
            include_archived=trash,
        )
        if visible != {record_id}:
            fail_not_found("A relation anchor was not found or is not readable")
        keys = (
            (relation.source.key,)
            if reverse
            else tuple(target.key for target in active_targets(relation))
        )
        values: list[object] = []
        for key in keys:
            ids = await related_identities(
                self._reader, decision, key, RelatedTo(relation, anchor, reverse)
            )
            values.extend(
                {"objectKey": key, "recordId": str(target_id)}
                if endpoint.polymorphic
                else str(target_id)
                for target_id in ids
            )
        return values if endpoint.many else (values[0] if values else None)
