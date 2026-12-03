"""Tabular export with ordinary record and relation visibility."""

import json
from dataclasses import dataclass
from itertools import batched
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import RecordQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_access import require_endpoint_read
from mp_crm.core.access.relation_hydration import RelationHydration, hydration_endpoints
from mp_crm.records.codec import encode
from mp_crm.records.errors import fail_localized_value
from mp_crm.records.field_catalogue import ENVELOPE_KEYS, record_envelope_value
from mp_crm.records.models import RecordResult
from mp_crm.records.selection import RelatedTo, RelatedToBatch
from mp_crm.relations.active_targets import active_targets
from mp_crm.relations.models import (
    RecordReference,
    RelationDefinition,
    RelationEndpoint,
)

type Cell = str | int | float | bool | None


def scalar(row: RecordResult, key: str) -> Cell:
    if key == "id":
        return str(row.id)
    value = encode(
        record_envelope_value(row, key) if key in ENVELOPE_KEYS else row.values.get(key)
    )
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return json.dumps(value, ensure_ascii=False)


@dataclass(frozen=True)
class RelatedColumnGroup:
    key: str
    relation: RelationDefinition
    reverse: bool
    children: tuple[str, ...]


class RecordExport:
    def __init__(
        self, queries: AuthorizedRecordQueries, authorization: RecordAuthorization
    ) -> None:
        self._queries = queries
        self._authorization = authorization

    async def rows(
        self,
        actor: UUID,
        object_key: str,
        fields: tuple[str, ...],
        query: RecordQuery,
        ids: tuple[UUID, ...] | None,
    ) -> list[list[Cell]]:
        decision = await self._authorization.resolve(actor, object_key)
        decision.require("read")
        keys = tuple(field.partition(".")[0] for field in fields)
        if any(key != "id" and not decision.field_readable(key) for key in keys):
            raise AccessDeniedError
        endpoints = {
            key: endpoint
            for chunk in batched(dict.fromkeys(keys), 50, strict=False)
            for key, endpoint in hydration_endpoints(
                decision, RelationHydration(chunk, 1)
            ).items()
        }
        if any(
            "." in field and key not in endpoints
            for field, key in zip(fields, keys, strict=True)
        ):
            fail_localized_value(
                "exportErrorRelatedField", "Related field is unavailable"
            )
        groups = tuple(
            RelatedColumnGroup(
                key,
                relation,
                reverse,
                tuple(
                    field.partition(".")[2]
                    for field in fields
                    if field.startswith(key + ".")
                ),
            )
            for key, (relation, reverse) in endpoints.items()
        )
        if ids is None:
            ids = tuple(
                key
                for key, _ in await self._queries.selection_snapshot(
                    actor, object_key, query, ordered=True
                )
            )
        result: list[list[Cell]] = []
        for batch in batched(ids, 50, strict=False):
            records = await self._queries.get_many(actor, object_key, batch)
            related: dict[tuple[UUID, str], Cell] = {}
            anchors = tuple(RecordReference(object_key, key) for key in batch)
            for group in groups:
                related.update(await self._related(actor, decision, group, anchors))
            result.extend(
                [
                    [
                        related.get((row.id, field))
                        if key in endpoints
                        else scalar(row, key)
                        for field, key in zip(fields, keys, strict=True)
                    ]
                    for row in records
                ]
            )
        return result

    async def _related(
        self,
        actor: UUID,
        decision: RecordDecision,
        group: RelatedColumnGroup,
        anchors: tuple[RecordReference, ...],
    ) -> dict[tuple[UUID, str], Cell]:
        endpoint = RelationEndpoint(group.relation, anchors[0], group.reverse)
        require_endpoint_read(decision, endpoint)
        targets = (
            (group.relation.source.key,)
            if group.reverse
            else tuple(t.key for t in active_targets(group.relation))
        )
        if group.children and (endpoint.many or len(targets) != 1):
            fail_localized_value(
                "exportErrorSingleRelation", "Related export requires a single relation"
            )
        result: dict[tuple[UUID, str], Cell] = {}
        labels: dict[UUID, list[str]] = {anchor.record_id: [] for anchor in anchors}
        for target in targets:
            target_decision = await self._authorization.resolve(
                actor, target, reference=True
            )
            if any(not target_decision.field_readable(key) for key in group.children):
                raise AccessDeniedError
            pages = await self._queries.related_labels_batch(
                decision,
                target,
                RelatedToBatch(group.relation, anchors, group.reverse),
                limit=50,
            )
            for anchor in anchors:
                page = pages[anchor.record_id]
                items = list(page.items)
                while len(items) < page.total:
                    extra = await self._queries.related_labels(
                        decision,
                        target,
                        RecordQuery(offset=len(items)),
                        RelatedTo(group.relation, anchor, group.reverse),
                    )
                    if not extra.items:
                        fail_localized_value(
                            "exportErrorChangedRelation",
                            "Relation changed during export",
                        )
                    items.extend(extra.items)
                for item in items:
                    title = item.reference_label or item.values.get(
                        target_decision.definition.title_field
                    )
                    labels[anchor.record_id].append(str(title or item.id))
                    if item.reference_readable is not False:
                        result.update(
                            {
                                (anchor.record_id, f"{group.key}.{child}"): scalar(
                                    item, child
                                )
                                for child in group.children
                            }
                        )
        for anchor_id, titles in labels.items():
            result[anchor_id, group.key] = (
                json.dumps(titles, ensure_ascii=False)
                if endpoint.many
                else next(iter(titles), None)
            )
        return result
