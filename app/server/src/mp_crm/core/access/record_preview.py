"""Authorize a read-only draft preview; never call record/relation writers."""

from dataclasses import replace
from datetime import UTC, datetime
from uuid import UUID

from mp_crm.calculations.calendar_fields import calendar_fields
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.calculation_visibility import CalculationVisibility
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.record_values import split_record_values
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.codec import decode
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.models import RecordResult
from mp_crm.records.projection import RecordProjection
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import RelationReplacement, replacement_from_value

MAX_PREVIEW_FIELDS = 256


class AuthorizedRecordPreview:
    def __init__(  # noqa: PLR0913 - explicit application ports
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        calculations: ICalculationRuntime,
        visibility: CalculationVisibility,
        writer: RecordWriter,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._scope = scope
        self._calculations = calculations
        self._visibility = visibility
        self._writer = writer

    async def execute(  # noqa: PLR0913 - explicit revision-fenced draft contract
        self,
        actor_id: UUID,
        object_key: str,
        model_revision: str,
        values: dict[str, object],
        record_id: UUID | None = None,
        expected_version: int | None = None,
        time_zone: str = "UTC",
        *,
        draft_record_id: UUID | None = None,
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            if len(values) > MAX_PREVIEW_FIELDS:
                fail_value("Preview accepts at most 256 fields")
            decision = await self._authorization.resolve(actor_id, object_key)
            require_model_revision(decision, model_revision)
            action = "create" if record_id is None else "update"
            decision.validate_values(values, action)
            if any(
                decision.definition.field(key).effective_editability
                not in (
                    {"editable", "read_only_after_create"}
                    if action == "create"
                    else {"editable"}
                )
                for key in values
            ):
                raise AccessDeniedError
            row = await self._row(
                decision, record_id, expected_version, draft_record_id, actor_id
            )
            calculated = calendar_fields(
                decision.definition, row.values, values, time_zone
            )
            decision.validate_values(calculated, action)
            # A draft may omit required values while the user is still typing.
            split = split_record_values(decision.definition, calculated, creating=False)
            scalars = {
                key: decode(decision.definition.field(key), value)
                for key, value in split.scalars.items()
            }
            row = replace(row, values={**row.values, **scalars})
            root = RecordReference(object_key, row.id)
            replacements = await self._replacements(decision, root, split.relations)
            preview = await self._calculations.preview(row, replacements)
            return await self._visibility.preview(decision, root, preview)

        return await self._uow.execute(operation, read=True)

    async def _row(
        self,
        decision: RecordDecision,
        record_id: UUID | None,
        expected_version: int | None,
        draft_record_id: UUID | None,
        actor_id: UUID,
    ) -> RecordResult:
        if record_id is not None:
            # Preview evaluates the draft once. Loading existing virtual outputs
            # first would spend the same calculation budget on obsolete values.
            row = await self._scope.require(
                decision,
                record_id,
                "update",
                projection=RecordProjection(
                    decision.definition.id,
                    frozenset(
                        field.id
                        for field in decision.definition.fields
                        if not field.virtual and not field.archived
                    ),
                ),
            )
            if row.version != expected_version:
                fail_conflict("Record changed; reload before previewing")
            return row
        values, numbers = (
            await self._writer.read_generated_draft(
                decision.definition, draft_record_id, actor_id
            )
            if draft_record_id is not None
            else ({}, {})
        )
        now = datetime.now(UTC)
        return RecordResult(
            decision.definition.key,
            UUID(int=0),
            1,
            now,
            now,
            None,
            {
                **{
                    field.key: decode(field, field.default)
                    for field in decision.definition.fields
                    if field.has_default
                    and not field.computed
                    and field.type not in {"relation", "relation_many"}
                },
                **values,
            },
            draft_record_id=draft_record_id,
            expression_numbers={**numbers},
        )

    async def _replacements(
        self, decision: RecordDecision, root: RecordReference, values: dict[str, object]
    ) -> tuple[RelationReplacement, ...]:
        graph = decision.graph
        if graph is None:
            raise AccessDeniedError
        replacements: list[RelationReplacement] = []
        for key, value in values.items():
            relation = graph.endpoint(root.object_key, key)
            reverse = not (
                relation.source.key == root.object_key
                and relation.spec.source_field == key
            )
            endpoint = RelationEndpoint(relation, root, reverse)
            decision.require(
                "assign"
                if key
                in {decision.definition.owner_field, decision.definition.group_field}
                else "relate"
            )
            change = replacement_from_value(endpoint, value)
            for target in change.targets:
                target_decision = replace(
                    decision, definition=graph.definition(target.object_key)
                )
                await self._scope.require(
                    target_decision,
                    target.record_id,
                    "read",
                    projection=RecordProjection(
                        target_decision.definition.id, frozenset()
                    ),
                )
            replacements.append(change)
        return tuple(replacements)
