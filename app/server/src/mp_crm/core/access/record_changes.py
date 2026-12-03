"""Current authorized edit snapshot plus per-field attribution, not audit access."""

from typing import cast
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import RecordQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_request import RelationAddress
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.i_audit_repository import IAuditRepository
from mp_crm.records.errors import fail_value
from mp_crm.records.serialization import record_payload
from mp_crm.relations.active_targets import active_targets
from mp_crm.relations.models import RecordReference

MAX_RELATION_VALUES = 50


class AuthorizedRecordChanges:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        queries: AuthorizedRecordQueries,
        relations: AuthorizedRelations,
        history: IAuditRepository,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._queries = queries
        self._relations = relations
        self._history = history

    async def read(
        self, actor: UUID, key: str, record_id: UUID, since: int
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            if type(since) is not int or since < 1:
                fail_value("sinceVersion must be positive")
            decision = await self._authorization.resolve(actor, key)
            record = await self._queries.get(actor, key, record_id)
            payload = record_payload(record)
            values = cast("dict[str, object]", payload["values"])
            names = {field: field for field in values}
            await self._relation_values(actor, decision, record_id, values, names)
            fields: list[dict[str, object]] = []
            for change in await self._history.field_changes(
                key, record_id, since, record.version
            ):
                name = names.get(str(change["field"]))
                if name is not None:
                    fields.append({**change, "field": name})
            return {
                "record": payload,
                "fields": fields,
            }

        return await self._uow.execute(operation, read=True)

    async def _relation_values(
        self,
        actor: UUID,
        decision: RecordDecision,
        record_id: UUID,
        values: dict[str, object],
        names: dict[str, str],
    ) -> None:
        if decision.graph is None:
            return
        key = decision.definition.key
        for field in decision.definition.fields:
            if field.type not in {
                "relation",
                "relation_many",
            } or not decision.field_readable(field.key):
                continue
            relation = decision.graph.endpoint(key, field.key)
            reverse = not (
                relation.source.key == key and relation.spec.source_field == field.key
            )
            targets = (relation.source,) if reverse else active_targets(relation)
            selected: list[object] = []
            for target in targets:
                try:
                    page = await self._relations.page(
                        actor,
                        RelationAddress(
                            relation.source.key,
                            relation.spec.key,
                            RecordReference(key, record_id),
                            reverse,
                        ),
                        RecordQuery(limit=MAX_RELATION_VALUES),
                        related_object=target.key,
                    )
                except AccessDeniedError:
                    break
                if page.total > MAX_RELATION_VALUES:
                    break
                selected.extend(
                    {"objectKey": item.object_key, "recordId": str(item.id)}
                    if relation.spec.polymorphic and not reverse
                    else str(item.id)
                    for item in page.items
                )
            else:
                values[field.key] = (
                    selected
                    if field.type == "relation_many"
                    else (selected[0] if selected else None)
                )
                names["$relation:" + str(relation.id)] = field.key
