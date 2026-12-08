"""Authorize a read-only draft preview; never call record/relation writers."""

from dataclasses import dataclass, replace
from datetime import UTC, datetime
from uuid import UUID

from mp_crm.calculations.calendar_fields import calendar_fields
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.calculation_visibility import CalculationVisibility
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_requests import RelatedDraft
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.record_values import split_record_values
from mp_crm.core.access.related_drafts import draft_child_endpoint
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.codec import decode
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.models import RecordResult
from mp_crm.records.projection import RecordProjection
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import RelationReplacement, replacement_from_value

MAX_PREVIEW_FIELDS = 256


@dataclass(frozen=True, slots=True)
class _PreviewMember:
    decision: RecordDecision
    row: RecordResult
    relations: dict[str, object]

    @property
    def reference(self) -> RecordReference:
        return RecordReference(self.row.object_key, self.row.id)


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
        related_drafts: tuple[RelatedDraft, ...] = (),
        parent_draft: RelatedDraft | None = None,
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(actor_id, object_key)
            require_model_revision(decision, model_revision)
            row = await self._row(
                decision, record_id, expected_version, draft_record_id, actor_id
            )
            root = self._member(
                decision, row, values, time_zone, creating=record_id is None
            )
            others: tuple[RecordResult, ...] = ()
            if parent_draft is not None or related_drafts:
                if draft_record_id is None:
                    fail_value("A related preview requires a draft identity")
                root, others, replacements = await self._related_preview(
                    actor_id, root, related_drafts, parent_draft, time_zone
                )
            else:
                replacements = await self._replacements(
                    decision, root.reference, root.relations
                )
            preview = await self._calculations.preview(root.row, replacements, others)
            return await self._visibility.preview(decision, root.reference, preview)

        return await self._uow.execute(operation, read=True)

    @staticmethod
    def _member(
        decision: RecordDecision,
        row: RecordResult,
        values: dict[str, object],
        time_zone: str,
        *,
        creating: bool = True,
    ) -> _PreviewMember:
        if len(values) > MAX_PREVIEW_FIELDS:
            fail_value("Preview accepts at most 256 fields")
        action = "create" if creating else "update"
        decision.validate_values(values, action)
        if any(
            not decision.definition.field(key).potentially_editable
            or decision.definition.field(key).effective_editability == "api_only"
            for key in values
        ):
            raise AccessDeniedError
        calculated = calendar_fields(decision.definition, row.values, values, time_zone)
        decision.validate_values(calculated, action)
        # A draft may omit required values while the user is still typing.
        split = split_record_values(decision.definition, calculated, creating=False)
        scalars = {
            key: decode(decision.definition.field(key), value)
            for key, value in split.scalars.items()
        }
        return _PreviewMember(
            decision, replace(row, values={**row.values, **scalars}), split.relations
        )

    async def _new_member(
        self, actor_id: UUID, draft: RelatedDraft, time_zone: str
    ) -> _PreviewMember:
        decision = await self._authorization.resolve(actor_id, draft.object_key)
        require_model_revision(decision, draft.model_revision)
        row = await self._row(decision, None, None, draft.record_id, actor_id)
        return self._member(
            decision, replace(row, id=draft.record_id), draft.values, time_zone
        )

    async def _related_preview(
        self,
        actor_id: UUID,
        root: _PreviewMember,
        related_drafts: tuple[RelatedDraft, ...],
        parent_draft: RelatedDraft | None,
        time_zone: str,
    ) -> tuple[
        _PreviewMember, tuple[RecordResult, ...], tuple[RelationReplacement, ...]
    ]:
        # Temporary until the ORM can evaluate proposed rows and edges together.
        root_id = root.row.draft_record_id
        if root_id is None:
            fail_value("A related preview requires a draft identity")
        root = replace(root, row=replace(root.row, id=root_id))
        parent = (
            await self._new_member(actor_id, parent_draft, time_zone)
            if parent_draft
            else root
        )
        children = [
            (draft.field_key, await self._new_member(actor_id, draft, time_zone))
            for draft in related_drafts
        ]
        if parent_draft is not None:
            children.append((parent_draft.field_key, root))
        members = [parent, *(child for _, child in children)]
        references = frozenset(member.reference for member in members)
        if len(references) != len(members) or len(
            {ref.record_id for ref in references}
        ) != len(members):
            fail_value("Draft record identity appears more than once")
        inverse_edges = [
            self._preview_inverse(parent, field, child) for field, child in children
        ]
        replacements: list[RelationReplacement] = []
        for member in members:
            replacements.extend(
                await self._replacements(
                    member.decision, member.reference, member.relations, references
                )
            )
        # The inferred child endpoint supplies the inverse even before the
        # parent picker includes the child currently being edited.
        for change in inverse_edges:
            replacements = [
                item for item in replacements if item.endpoint != change.endpoint
            ]
            replacements.append(change)
        return (
            root,
            tuple(member.row for member in members if member is not root),
            tuple(replacements),
        )

    @staticmethod
    def _preview_inverse(
        parent: _PreviewMember, field: str, child: _PreviewMember
    ) -> RelationReplacement:
        inverse = draft_child_endpoint(
            parent.decision, field, parent.row.id, child.row.object_key, child.row.id
        )
        inverse_field = inverse.field
        if inverse_field is None:
            raise AccessDeniedError
        if not child.decision.field_writable(inverse_field, "create"):
            raise AccessDeniedError
        child.decision.require("relate")
        targets = ()
        if inverse_field in child.relations:
            targets = replacement_from_value(
                inverse, child.relations[inverse_field]
            ).targets
            if parent.reference not in targets:
                fail_value("A related draft refers to a different parent")
        return RelationReplacement(inverse, targets or (parent.reference,))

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
        self,
        decision: RecordDecision,
        root: RecordReference,
        values: dict[str, object],
        drafts: frozenset[RecordReference] = frozenset(),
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
                if target in drafts:
                    continue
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
