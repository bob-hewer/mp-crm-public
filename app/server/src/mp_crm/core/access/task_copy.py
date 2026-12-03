"""Prepare a Task draft with authorized field and relation reads."""

from uuid import UUID

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.records.codec import encode
from mp_crm.records.models import RecordResult

_PLACEMENT_INTENT = frozenset({"typeId", "boardId"})


async def task_copy_values(
    relations: AuthorizedRelations,
    actor: UUID,
    decision: RecordDecision,
    record: RecordResult,
    excluded: frozenset[str],
) -> dict[str, object]:
    values: dict[str, object] = {}
    for field in decision.definition.fields:
        key = field.key
        if (
            key in excluded
            or field.archived
            or (
                field.effective_editability != "editable"
                and not (
                    key in _PLACEMENT_INTENT
                    and field.effective_editability == "api_only"
                )
            )
            or not decision.field_readable(key)
            or not decision.field_writable(key, "create")
        ):
            continue
        if field.type in {"relation", "relation_many"}:
            values[key] = await relations.field_value(actor, "Task", record.id, key)
        elif key in record.values:
            values[key] = encode(record.values[key])
    return values
