"""Application command service for dynamic record mutations."""

from dataclasses import replace
from datetime import datetime
from uuid import UUID, uuid4

from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.calculations.record_hook import require_runtime
from mp_crm.core.access.crm_task_roots import CrmTaskRoots
from mp_crm.core.access.record_values import RelationValueChange
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.collaboration.attachment_bindings import AttachmentBindings
from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import current_context, execution_context
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.options.availability import selected_keys
from mp_crm.options.rules import needs_resolver
from mp_crm.options.runtime import OptionRuntime
from mp_crm.orm.configuration.phone_defaults import with_phone_defaults
from mp_crm.orm.configuration.translation_text import common_translations
from mp_crm.orm.contact_field_upgrade import (
    resolve_contact_issues,
    unchanged_contact_issues,
)
from mp_crm.orm.crm_wip import entered_pipeline_stage
from mp_crm.orm.generated_drafts import (
    discard_draft,
    draft_allocations,
    draft_generated_values,
    lock_draft,
    reserve_draft,
)
from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.orm.resource_constraints import protect_booked_target, require_calendar_plan
from mp_crm.orm.task_dependencies import require_predecessors
from mp_crm.orm.task_wip import require_placement_capacity, require_wip
from mp_crm.pipelines.runtime import PipelinePreparation, PipelineRuntime
from mp_crm.records.authorship import mutation_author
from mp_crm.records.codec import decode, encode
from mp_crm.records.errors import (
    FieldFailure,
    TrashRetentionExpiredError,
    ValueValidationError,
    fail_conflict,
    fail_not_found,
    fail_value,
    field_failure,
    require_valid_fields,
)
from mp_crm.records.field_catalogue import RECORD_ID_FIELD, record_field_values
from mp_crm.records.field_editing import RecordEditGate
from mp_crm.records.field_rules import (
    RelationWriteScope,
    has_validation,
    validate_rule_values,
)
from mp_crm.records.field_validation import FieldValidation
from mp_crm.records.filter_matcher import ConditionContext
from mp_crm.records.generated_values import (
    MAX_GENERATED_FILL_SIZE,
    GeneratedFieldFillBatch,
    generated_field_fingerprint,
)
from mp_crm.records.lifecycle import (
    TRASH_EDGE_BATCH,
    TRASH_RETENTION,
    PurgeProgress,
    retention_operation,
)
from mp_crm.records.models import ObjectDefinition, RecordResult, ScalarValue
from mp_crm.records.operation_scope import record_operation, record_target
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.selection import RecordSelection
from mp_crm.records.task_completion import (
    PENDING_WORKFLOW_TASK_STATES,
    apply_task_completion,
    require_completed_subtasks,
    task_workflow_status,
)
from mp_crm.records.task_deadline import ScheduleOrigin
from mp_crm.records.task_list_lifecycle import require_archivable_task_list
from mp_crm.records.task_placement import TaskPlacement
from mp_crm.records.value_preparation import prepare_create_values
from mp_crm.records.write_access import RecordWriteAccess
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference


class RecordWriter:
    """Validate commands, coordinate UoW, and delegate SQL to the repository."""

    def __init__(  # noqa: PLR0913 - Common mutation dependencies and field binding.
        self,
        unit_of_work: IUnitOfWork,
        registry: Registry,
        repository: RecordRepository,
        access: RecordWriteAccess | None = None,
        *,
        resources: ResourceStore,
        calculations: ICalculationRuntime | None = None,
        attachments: AttachmentBindings | None = None,
        editing: RecordEditGate | None = None,
        pipelines: PipelineRuntime | None = None,
        options: OptionRuntime | None = None,
        validation: FieldValidation | None = None,
        relations: AuthorizedRelations | None = None,
        crm_roots: CrmTaskRoots | None = None,
    ) -> None:
        self._unit_of_work, self._registry, self._repository = (
            unit_of_work,
            registry,
            repository,
        )
        self._access = access if access is not None else RecordWriteAccess()
        self._resources = resources
        self._calculations = calculations
        self._attachments = attachments
        self._editing = editing
        self._pipelines = pipelines
        self._options = options
        self._validation = validation
        self._relations = relations
        self._crm_roots = crm_roots

    async def pipeline_preparation(  # noqa: PLR0913 - one composed record candidate
        self,
        actor: UUID,
        definition: ObjectDefinition,
        current: RecordResult | None,
        values: dict[str, object],
        time_zone: str = "UTC",
        candidate: dict[str, object] | None = None,
    ) -> PipelinePreparation | None:
        return (
            await self._pipelines.preparation(
                definition,
                values,
                current,
                actor,
                candidate if candidate is not None else values,
                time_zone,
            )
            if self._pipelines
            else None
        )

    async def _pipeline_values(  # noqa: PLR0913 - same common record input and internal proof
        self,
        definition: ObjectDefinition,
        values: dict[str, object],
        current: RecordResult | None,
        actor: UUID | None,
        candidate: dict[str, object] | None,
        preparation: PipelinePreparation | None,
    ) -> PipelinePreparation | None:
        if self._pipelines is None:
            if preparation is not None:
                fail_value("Pipeline preparation requires the runtime")
            return None
        if preparation is not None:
            await self._pipelines.verify(preparation, definition, current, actor)
            return preparation
        return await self._pipelines.preparation(
            definition, values, current, actor, candidate
        )

    async def _effect_relations(
        self,
        definition: ObjectDefinition,
        record: RecordResult,
        actor: UUID | None,
        preparation: PipelinePreparation | None,
        *,
        creating: bool,
    ) -> bool:
        values = (
            {
                key: value
                for key, value in preparation.effect_values.items()
                if definition.field(key).type in {"relation", "relation_many"}
            }
            if preparation
            else {}
        )
        if not values:
            return False
        if self._relations is None or actor is None or self._pipelines is None:
            fail_value(
                "Pipeline relation effects require the authorized relation adapter"
            )
        decision = await self._pipelines.authorization.resolve(actor, definition.key)
        result = await self._relations.replace_record_values(
            RelationValueChange(
                actor,
                decision,
                record,
                values,
                "create" if creating else "update",
                record.version,
            )
        )
        return result.changed

    async def option_context(
        self,
        actor: UUID | None,
        definition: ObjectDefinition,
        current: RecordResult,
        draft: dict[str, object],
    ) -> ConditionContext | None:
        return (
            await self._options.capture(actor, definition, current, draft)
            if self._options
            else None
        )

    async def editing_version(
        self,
        actor: UUID | None,
        current: RecordResult,
        values: dict[str, object],
        expected: int,
    ) -> int:
        return (
            await self._editing.prepare(actor, current, values, expected)
            if self._editing
            else expected
        )

    async def editing_finished(
        self, record: RecordResult, values: dict[str, object]
    ) -> None:
        if self._editing:
            await self._editing.finish(record, values)

    async def import_timestamps(
        self,
        definition: ObjectDefinition,
        record_id: UUID,
        timestamps: tuple[datetime | None, datetime | None],
    ) -> None:
        """Finalize source dates after create-time relation and placement changes."""
        await self._repository.import_timestamps(definition, record_id, timestamps)

    async def reserve_generated_draft(
        self, definition: ObjectDefinition, record_id: UUID, actor_id: UUID
    ) -> tuple[dict[str, str], dict[str, str]]:
        await self._prepare_calculations()
        return await reserve_draft(
            self._repository.session, definition, record_id, actor_id
        )

    async def discard_generated_draft(
        self, definition: ObjectDefinition, record_id: UUID, actor_id: UUID
    ) -> None:
        await discard_draft(
            self._repository.session, record_id, definition.id, actor_id
        )

    async def read_generated_draft(
        self, definition: ObjectDefinition, record_id: UUID, actor_id: UUID
    ) -> tuple[dict[str, str], dict[str, str]]:
        allocations = await draft_allocations(
            self._repository.session, record_id, definition.id, actor_id
        )
        return draft_generated_values(definition, allocations)

    async def create(  # noqa: PLR0913 - Common create contract and localized default title.
        self,
        object_key: str,
        values: dict[str, object],
        *,
        actor_id: UUID | None = None,
        root_initial: tuple[str, datetime | None] | None = None,
        required_fields: frozenset[str] | None = None,
        record_id: UUID | None = None,
        title_locale: str = "en",
        candidate_values: dict[str, object] | None = None,
        pipeline_preparation: PipelinePreparation | None = None,
        imported_timestamps: tuple[datetime | None, datetime | None] | None = None,
    ) -> RecordResult:
        """Create an active record at version one."""
        identity = record_id or uuid4()
        candidate = {
            **(candidate_values if candidate_values is not None else values),
            RECORD_ID_FIELD: str(identity),
        }

        async def operation() -> RecordResult:
            await self._prepare_calculations()
            definition = await self._registry.get(self._repository.session, object_key)
            self._check_create_access(definition, values, pipeline_preparation)
            allocations: dict[str, str] = {}
            if record_id is not None:
                await lock_draft(self._repository.session, identity)
                allocations = await draft_allocations(
                    self._repository.session, identity, definition.id, actor_id
                )
            generated, _ = draft_generated_values(definition, allocations)
            pipeline = await self._pipeline_values(
                definition,
                values,
                None,
                actor_id,
                candidate,
                pipeline_preparation,
            )
            prepared = (
                {
                    key: value
                    for key, value in pipeline.values.items()
                    if definition.field(key).type not in {"relation", "relation_many"}
                }
                if pipeline
                else values
            )
            normalized = await self._prepare_create_payload(
                definition,
                prepared,
                supplied=values,
                actor_id=actor_id,
                required_fields=required_fields,
                draft={
                    **candidate,
                    **(pipeline.values if pipeline else {}),
                    **generated,
                },
                root_initial=root_initial,
                title_locale=title_locale,
                allocate_title=True,
            )
            await self._repository.generate_values(definition, normalized, allocations)
            created = await self._repository.create(
                definition,
                normalized,
                actor_id=mutation_author(actor_id),
                record_id=identity,
                imported_timestamps=imported_timestamps,
            )
            if entered_pipeline_stage(definition, None, normalized) or (
                object_key == "Task" and normalized.get("boardId")
            ):
                await require_wip(
                    self._resources,
                    created,
                    {},
                    creating=True,
                )
            await self._bind_attachments(actor_id, definition, created.id, normalized)
            pipeline_relations_changed = False
            if pipeline_preparation is None:
                pipeline_relations_changed = await self._effect_relations(
                    definition,
                    created,
                    actor_id,
                    pipeline,
                    creating=True,
                )
            # A freshly inserted task has no hierarchy or dependencies before
            # relation initialization. Later relation writes invalidate the graph.
            empty_schedule = (
                object_key == "Task"
                and not pipeline_relations_changed
                and all(
                    created.values.get(key) is None
                    for key in (
                        "startAt",
                        "scheduledEndAt",
                        "dueAt",
                        "duration",
                        "typeId",
                    )
                )
            )
            completed = await self._finish_calculations(
                created, initial_empty_schedule=empty_schedule, creating=True
            )
            if allocations:
                await discard_draft(
                    self._repository.session, identity, definition.id, actor_id
                )
            if self._pipelines:
                await self._pipelines.saved(
                    definition, None, completed, mutation_author(actor_id)
                )
            if self._crm_roots is not None:
                return await self._crm_roots.after_saved(
                    self, definition, None, completed, actor_id
                )
            return completed

        with record_operation(frozenset({object_key})):
            return await self._unit_of_work.execute(operation)

    async def fill_generated_field_batch(  # noqa: PLR0913 - explicit job fence and cursor
        self,
        object_key: str,
        field_id: UUID,
        *,
        actor_id: UUID,
        expected_fingerprint: str,
        limit: int,
        after: tuple[datetime, UUID] | None = None,
    ) -> GeneratedFieldFillBatch:
        """Fill one page with identity version updates and effects in its UoW."""
        if not 1 <= limit <= MAX_GENERATED_FILL_SIZE:
            fail_value("Generated field fill page size must be from 1 to 100")

        async def operation() -> GeneratedFieldFillBatch:
            await self._prepare_calculations()
            definition = await self._registry.get(self._repository.session, object_key)
            field = next(
                (item for item in definition.fields if item.id == field_id), None
            )
            if (
                definition.archived
                or field is None
                or field.archived
                or not field.generated
                or generated_field_fingerprint(field) != expected_fingerprint
            ):
                fail_conflict(
                    "Published generated field changed after fill was requested"
                )
            rows, done = await self._repository.generated_fill_page(
                definition, field, after=after, limit=limit
            )
            references: set[RecordReference] = set()
            for record, value in rows:
                await self._repository.update_values(
                    definition,
                    record.id,
                    {field.key: value},
                    record.version + 1,
                    record.deleted_at,
                    actor_id=mutation_author(actor_id),
                )
                references.add(RecordReference(object_key, record.id))
            if self._calculations is not None and references:
                changed = frozenset(references)
                changed_fields = frozenset({field.key, "updatedAt", "updatedBy"})
                await self._calculations.changed(
                    changed,
                    changed,
                    changed_fields=dict.fromkeys(changed, changed_fields),
                )
            if rows:
                last = rows[-1][0]
                return GeneratedFieldFillBatch(
                    len(rows), (last.created_at, last.id), done
                )
            return GeneratedFieldFillBatch(0, after, done)

        with record_operation(frozenset({object_key})):
            return await self._unit_of_work.execute(operation)

    async def validate_create(  # noqa: PLR0913 - Same inputs as authorized creation.
        self,
        definition: ObjectDefinition,
        values: dict[str, object],
        *,
        actor_id: UUID,
        required_fields: frozenset[str],
        title_locale: str,
        draft: dict[str, object],
        pipeline: PipelinePreparation | None,
    ) -> None:
        """Check a prepared authorized candidate inside its caller's read UoW."""
        self._check_create_access(definition, values, pipeline)
        await self._prepare_create_payload(
            definition,
            values,
            supplied=values,
            actor_id=actor_id,
            required_fields=required_fields,
            draft=draft,
            title_locale=title_locale,
            allocate_title=False,
        )

    def _check_create_access(
        self,
        definition: ObjectDefinition,
        values: dict[str, object],
        pipeline: PipelinePreparation | None,
    ) -> None:
        self._access.check(
            definition,
            "create",
            {
                key: value
                for key, value in values.items()
                if pipeline is None
                or definition.field(key).config.get("pipelineRole") != "enteredAt"
            },
        )

    async def _prepare_create_payload(  # noqa: PLR0913 - Shared pre-insert validation.
        self,
        definition: ObjectDefinition,
        prepared: dict[str, object],
        *,
        supplied: dict[str, object],
        actor_id: UUID | None,
        required_fields: frozenset[str] | None,
        draft: dict[str, object],
        title_locale: str,
        allocate_title: bool,
        root_initial: tuple[str, datetime | None] | None = None,
    ) -> dict[str, ScalarValue]:
        required = (
            required_fields | {definition.title_field}
            if required_fields is not None
            else None
        )
        effective = await with_phone_defaults(
            self._repository.session, definition, prepared
        )
        normalized = self._create_values(effective, prepared, required)
        apply_task_completion(
            definition,
            None,
            normalized,
            outcome=root_initial[0] if root_initial else None,
        )
        if root_initial:
            normalized["completedAt"] = root_initial[1]
            normalized["isCrmRoot"] = True
        self._require_option_runtime(definition, None, normalized)
        if self._options:
            # Generated placeholders do not override the draft's issued values.
            await self._options.validate(
                definition,
                None,
                {
                    key: encode(value)
                    for key, value in normalized.items()
                    if not definition.field(key).generated
                },
                actor_id,
                draft=draft,
            )
        envelope = (
            {RECORD_ID_FIELD: str(draft[RECORD_ID_FIELD])}
            if RECORD_ID_FIELD in draft
            else {}
        )
        validate_rule_values(
            definition,
            {**normalized, **envelope},
            {key: normalized[key] for key in supplied},
            required_fields=required,
        )
        if await self._fill_untitled_title(
            definition, normalized, title_locale, allocate=allocate_title
        ):
            validate_rule_values(
                definition,
                {**normalized, **envelope},
                {key: normalized[key] for key in supplied},
                required_fields=required,
            )
        await self._validate_fields(actor_id, definition, None, draft, normalized)
        return normalized

    async def _validate_fields(  # noqa: PLR0913 - validated record candidate and its applied edge delta.
        self,
        actor: UUID | None,
        definition: ObjectDefinition,
        current: RecordResult | None,
        draft: dict[str, object],
        normalized: dict[str, ScalarValue],
        edited_relations: frozenset[str] | None = None,
    ) -> None:
        if not has_validation(definition):
            return
        if self._validation is None:
            fail_value(
                "Dynamic field validation requires the record validation runtime"
            )
        candidate = draft | {
            key: encode(value)
            for key, value in normalized.items()
            if not definition.field(key).computed
            and not definition.field(key).generated
        }
        await self._validation.validate(
            actor,
            definition,
            current,
            candidate,
            links=RelationWriteScope(edited_relations)
            if edited_relations is not None
            else None,
        )

    async def update(  # noqa: PLR0913 - persistence mutation contract
        self,
        object_key: str,
        record_id: UUID,
        expected_version: int,
        patch: dict[str, object],
        *,
        force_version_bump: bool = False,
        milestones: frozenset[UUID] = frozenset(),
        time_zone: str = "UTC",
        task_placement: TaskPlacement | None = None,
        root_outcome: str | None = None,
        actor_id: UUID | None = None,
        title_locale: str = "en",
        candidate_values: dict[str, object] | None = None,
        option_context: ConditionContext | None = None,
        edited_relations: frozenset[str] | None = None,
        pipeline_preparation: PipelinePreparation | None = None,
    ) -> RecordResult:
        """Apply a partial active-record update with optimistic locking."""

        async def operation() -> RecordResult:
            await self._prepare_calculations()
            definition, current = await self._locked(
                definition_key=object_key, record_id=record_id
            )
            version = await self.editing_version(
                actor_id, current, patch, expected_version
            )
            self._assert_version(current, version)
            self._access.check(
                definition,
                "update",
                {
                    key: value
                    for key, value in patch.items()
                    if pipeline_preparation is None
                    or definition.field(key).config.get("pipelineRole") != "enteredAt"
                },
                placement=task_placement,
            )
            await protect_booked_target(self._resources, current, patch)
            pipeline = await self._pipeline_values(
                definition,
                patch,
                current,
                actor_id,
                candidate_values,
                pipeline_preparation,
            )
            prepared = (
                {
                    key: value
                    for key, value in pipeline.values.items()
                    if definition.field(key).type not in {"relation", "relation_many"}
                }
                if pipeline
                else patch
            )
            local_context = option_context
            if pipeline_preparation is None and pipeline:
                local_context = await self.option_context(
                    actor_id,
                    definition,
                    current,
                    {**(candidate_values or {}), **pipeline.values},
                )
                force_bump = await self._effect_relations(
                    definition,
                    current,
                    actor_id,
                    pipeline,
                    creating=False,
                )
            else:
                force_bump = False
            effective = await with_phone_defaults(
                self._repository.session, definition, prepared
            )
            normalized = self._patch_values(effective, prepared)
            await require_calendar_plan(self._resources, current, normalized)
            await require_placement_capacity(
                self._resources,
                current,
                normalized,
                placement=task_placement is not None,
            )
            if entered_pipeline_stage(definition, current, normalized):
                await require_wip(
                    self._resources,
                    current,
                    normalized,
                )
            self._check_task_completion(current, normalized, task_placement)
            outcome = task_placement.outcome if task_placement else root_outcome
            apply_task_completion(definition, current, normalized, outcome=outcome)
            await require_predecessors(
                self._registry,
                self._repository.session,
                definition,
                current,
                normalized,
            )
            if not self._access.workflow_tasks:
                await require_completed_subtasks(
                    self._repository, self._registry, definition, current, normalized
                )
            self._require_option_runtime(definition, current, normalized)
            if self._options:
                await self._options.validate(
                    definition,
                    current,
                    {key: encode(value) for key, value in normalized.items()},
                    actor_id,
                    draft={
                        **(candidate_values or {}),
                        **(pipeline.values if pipeline else {}),
                    },
                    context=local_context,
                )
            unchanged_invalid = await unchanged_contact_issues(
                self._repository.session,
                definition,
                record_id,
                current.values,
                normalized,
            )
            validate_rule_values(
                definition,
                {**record_field_values(current, definition), **normalized},
                normalized,
                before=current.values,
                unchanged_invalid_contacts=unchanged_invalid,
            )
            if await self._fill_untitled_title(
                definition, normalized, title_locale, allocate=True
            ):
                validate_rule_values(
                    definition,
                    {**record_field_values(current, definition), **normalized},
                    normalized,
                    before=current.values,
                    unchanged_invalid_contacts=unchanged_invalid,
                )
            await self._validate_fields(
                actor_id,
                definition,
                current,
                (candidate_values or {}) | (pipeline.values if pipeline else {}),
                normalized,
                edited_relations,
            )
            await self._bind_attachments(actor_id, definition, record_id, normalized)
            await resolve_contact_issues(
                self._repository.session, definition, record_id, normalized
            )
            if not (force_version_bump or force_bump) and all(
                current.values[key] == value for key, value in normalized.items()
            ):
                await self.editing_finished(current, patch)
                return (
                    (await self._calculations.read((current,)))[0]
                    if self._calculations is not None
                    else current
                )
            updated = await self._repository.update_values(
                definition,
                record_id,
                normalized,
                current.version + 1,
                current.deleted_at,
                actor_id=mutation_author(actor_id),
            )
            await self.editing_finished(updated, patch)
            completed = await self._finish_calculations(
                updated,
                schedule_origin=ScheduleOrigin(current, time_zone, milestones)
                if object_key == "Task"
                else None,
                changed_fields=frozenset(
                    key
                    for key, value in normalized.items()
                    if current.values[key] != value
                ),
            )
            if self._pipelines:
                await self._pipelines.saved(
                    definition, current, completed, mutation_author(actor_id)
                )
            if self._crm_roots is not None:
                return await self._crm_roots.after_saved(
                    self, definition, current, completed, actor_id
                )
            return completed

        with (
            record_operation(frozenset({object_key})),
            record_target(
                RecordReference(object_key, record_id), fields=frozenset(patch)
            ),
        ):
            return await self._unit_of_work.execute(operation)

    def _require_option_runtime(
        self,
        definition: ObjectDefinition,
        current: RecordResult | None,
        values: dict[str, ScalarValue],
    ) -> None:
        if self._options is not None:
            return
        for key, value in values.items():
            field = definition.field(key)
            if field.type not in {"enum", "multi_enum"} or not needs_resolver(field):
                continue
            previous = current.values.get(key) if current else None
            if set(selected_keys(field, value)) - set(selected_keys(field, previous)):
                fail_value(
                    "Option-enabled field assignments require the option runtime"
                )

    async def _fill_untitled_title(
        self,
        definition: ObjectDefinition,
        values: dict[str, ScalarValue],
        locale: str,
        *,
        allocate: bool,
    ) -> bool:
        title = definition.field(definition.title_field)
        if (
            title.computed
            or title.key not in values
            or values[title.key] not in (None, "")
        ):
            return False
        number = await self._repository.next_untitled_number(
            definition, allocate=allocate
        )
        wording = await common_translations(self._repository.session, locale)
        pattern = ui_message(locale, "recordUntitledTitle", wording)
        values[title.key] = decode(title, pattern.replace("{value1}", f"{number:02d}"))
        return True

    async def _bind_attachments(
        self,
        actor: UUID | None,
        definition: ObjectDefinition,
        record_id: UUID,
        values: dict[str, ScalarValue],
    ) -> None:
        if any(
            field.type in {"attachments", "image"} and values.get(field.key) is not None
            for field in definition.fields
        ):
            if self._attachments is None:
                fail_value("Attachment binding is not configured")
            await self._attachments.bind(actor, definition, record_id, values)

    async def archive(
        self,
        object_key: str,
        record_id: UUID,
        expected_version: int,
        *,
        actor_id: UUID | None = None,
    ) -> RecordResult:
        """Legacy archive alias: the existing marker now means the 100-day trash."""
        return await self._change_archive_state(
            object_key,
            record_id,
            expected_version,
            action="archive",
            actor_id=actor_id,
        )

    async def delete(
        self,
        object_key: str,
        record_id: UUID,
        expected_version: int,
        *,
        actor_id: UUID | None = None,
    ) -> None:
        """Move to trash; an ordinary command never physically deletes a record."""
        await self._change_archive_state(
            object_key,
            record_id,
            expected_version,
            actor_id=actor_id,
            action="delete",
        )

    async def purge_trash(
        self,
        definition: ObjectDefinition,
        selection: RecordSelection,
        target: tuple[UUID, int] | None,
    ) -> int:
        """Permanently remove selected trash in the authorized command transaction."""
        if definition.persistence != "physical":
            fail_value("Trash is only available for ordinary records")
        await self._prepare_calculations()
        if target is not None:
            selection = replace(selection, record_ids=(target[0],))
        record_ids = await self._repository.lock_trash_ids(definition, selection)
        if target is not None and not record_ids:
            fail_not_found("Record not found in trash")
        graph = RelationGraph(await self._registry.all(self._repository.session))
        for record_id in record_ids:
            current = await self._repository.get(
                definition, record_id, include_archived=True, lock=True
            )
            if current is None or current.deleted_at is None:
                fail_not_found("Record not found in trash")
            if target is not None:
                self._assert_version(current, target[1])
            while await self._repository.drain_edges(
                definition, current, graph, TRASH_EDGE_BATCH
            ):
                continue
            await self._repository.delete(definition, current)
        return len(record_ids)

    async def purge_expired(self, object_key: str, record_id: UUID) -> bool:
        """Compatibility entry point for one bounded retention transaction."""
        return (await self.drain_expired(object_key, record_id)).purged

    async def drain_expired(
        self,
        object_key: str,
        record_id: UUID,
        *,
        edge_limit: int = TRASH_EDGE_BATCH,
        expected_deleted_at: datetime | None = None,
        operation_id: UUID | None = None,
    ) -> PurgeProgress:
        """One atomic, resumable edge drain, or the separate final purge."""
        if not 1 <= edge_limit <= TRASH_EDGE_BATCH:
            fail_value("Invalid retention edge batch limit")
        context = current_context()
        if (
            context.origin != "maintenance"
            or context.actor_user_id != SYSTEM_USER_ID
            or context.effective_user_id != SYSTEM_USER_ID
        ):
            fail_value("Physical purge is restricted to the System retention operation")

        async def operation() -> PurgeProgress:
            await self._prepare_calculations()
            definition = await self._registry.get(self._repository.session, object_key)
            if definition.persistence != "physical":
                return PurgeProgress(0, done=True)
            current = await self._repository.get(
                definition, record_id, include_archived=True, lock=True
            )
            if (
                current is None
                or current.deleted_at is None
                or current.deleted_at + TRASH_RETENTION > await self._repository.clock()
                or (
                    expected_deleted_at is not None
                    and current.deleted_at != expected_deleted_at
                )
            ):
                return PurgeProgress(0, done=True)
            graph = RelationGraph(await self._registry.all(self._repository.session))
            expected_operation = retention_operation(
                definition.id, current.id, current.deleted_at
            )
            if operation_id is not None and operation_id != expected_operation:
                raise ExecutionValidationError
            operation_context = replace(
                context,
                correlation_id=expected_operation,
            )
            with execution_context(operation_context):
                removed = await self._repository.drain_edges(
                    definition, current, graph, edge_limit
                )
                if removed:
                    return PurgeProgress(removed, done=False)
                await self._repository.delete(definition, current)
            return PurgeProgress(0, done=True, purged=True)

        # One Tag can be linked to many object types. Its physical retention
        # cleanup needs the maintenance fence, while ordinary writes stay scoped.
        with record_operation(None if object_key == "Tag" else frozenset({object_key})):
            return await self._unit_of_work.execute(operation)

    async def restore(
        self,
        object_key: str,
        record_id: UUID,
        expected_version: int,
        *,
        actor_id: UUID | None = None,
    ) -> RecordResult:
        """Restore a soft-deleted record; repeated restore is a locked no-op."""
        return await self._change_archive_state(
            object_key,
            record_id,
            expected_version,
            action="restore",
            actor_id=actor_id,
        )

    async def _change_archive_state(
        self,
        object_key: str,
        record_id: UUID,
        expected_version: int,
        *,
        action: str,
        actor_id: UUID | None,
    ) -> RecordResult:
        async def operation() -> RecordResult:
            await self._prepare_calculations()
            definition, current = await self._locked(
                definition_key=object_key, record_id=record_id
            )
            self._assert_version(current, expected_version)
            archived = action != "restore"
            if action == "delete" and definition.persistence != "physical":
                fail_value("System records require their domain lifecycle")
            self._access.check(definition, action, {})
            if (
                action == "restore"
                and definition.persistence == "physical"
                and current.deleted_at is not None
                and current.deleted_at + TRASH_RETENTION
                <= await self._repository.clock()
            ):
                raise TrashRetentionExpiredError
            if (current.deleted_at is not None) == archived:
                return (
                    (await self._calculations.read((current,)))[0]
                    if self._calculations is not None
                    else current
                )
            if object_key == "Task" and current.values.get("isCrmRoot"):
                fail_value("A CRM root task belongs to its source record")
            if archived:
                if task_workflow_status(current) in PENDING_WORKFLOW_TASK_STATES:
                    fail_value(
                        "Resolve or cancel the workflow before deleting this task"
                    )
                await protect_booked_target(self._resources, current, None)
                await require_archivable_task_list(
                    self._repository, self._registry, current
                )
            deleted_at = await self._repository.clock() if archived else None
            updated = await self._repository.update_values(
                definition,
                record_id,
                {},
                current.version + 1,
                deleted_at,
                actor_id=mutation_author(actor_id),
            )
            return await self._finish_calculations(updated)

        with record_operation(frozenset({object_key})):
            return await self._unit_of_work.execute(operation)

    def _check_task_completion(
        self,
        current: RecordResult,
        normalized: dict[str, ScalarValue],
        task_placement: TaskPlacement | None,
    ) -> None:
        if (
            task_workflow_status(current) is not None
            and "completed" in normalized
            and normalized["completed"] != current.values["completed"]
            and not self._access.workflow_tasks
        ):
            fail_value("Only the linked workflow can change this task's completion")
        if (
            current.object_key == "Task"
            and current.values.get("boardId") is not None
            and "completed" in normalized
            and normalized["completed"] != current.values["completed"]
            and (
                task_placement is None
                or task_placement.completed != normalized["completed"]
            )
        ):
            fail_value("Change a placed task's completion through its board transition")

    async def _prepare_calculations(self) -> None:
        if self._calculations is not None:
            await self._calculations.lock()
        else:
            require_runtime(await self._registry.all(self._repository.session), None)

    async def _finish_calculations(
        self,
        record: RecordResult,
        *,
        changed_fields: frozenset[str] | None = None,
        schedule_origin: ScheduleOrigin | None = None,
        initial_empty_schedule: bool = False,
        creating: bool = False,
    ) -> RecordResult:
        if self._calculations is None:
            return record
        reference = RecordReference(record.object_key, record.id)
        await self._calculations.changed(
            frozenset({reference}),
            frozenset({reference}),
            schedule_origin=schedule_origin,
            initial_empty_schedule=initial_empty_schedule,
            new_record=reference if creating else None,
            changed_fields=None
            if changed_fields is None
            else {reference: changed_fields | {"updatedAt", "updatedBy"}},
        )
        definition = await self._registry.get(
            self._repository.session, record.object_key
        )
        current = await self._repository.get(
            definition, record.id, include_archived=True, lock=True
        )
        if current is None:
            fail_not_found("Calculated record disappeared within its transaction")
        return (await self._calculations.read((current,)))[0]

    async def _locked(
        self, *, definition_key: str, record_id: UUID
    ) -> tuple[ObjectDefinition, RecordResult]:
        definition = await self._registry.get(self._repository.session, definition_key)
        current = await self._repository.get(
            definition, record_id, include_archived=True, lock=True
        )
        if current is None:
            fail_not_found(f"Record '{record_id}' was not found for '{definition_key}'")
        return definition, current

    @staticmethod
    def _assert_version(record: RecordResult, expected_version: int) -> None:
        if record.version != expected_version:
            message = (
                f"Expected version {expected_version}, current version is "
                f"{record.version}"
            )
            fail_conflict(message)

    @staticmethod
    def _patch_values(
        definition: ObjectDefinition, values: dict[str, object]
    ) -> dict[str, ScalarValue]:
        RecordWriter._check_keys(definition, values)
        for key in values:
            if definition.field(key).generated:
                fail_value(f"Generated field {key!r} cannot be changed")
        normalized: dict[str, ScalarValue] = {}
        errors: list[FieldFailure] = []
        for key, value in values.items():
            try:
                normalized[key] = decode(definition.field(key), value)
            except ValueValidationError as error:
                errors.append(field_failure(key, error))
        require_valid_fields(tuple(errors))
        return normalized

    @staticmethod
    def _create_values(
        definition: ObjectDefinition,
        values: dict[str, object],
        required_fields: frozenset[str] | None = None,
    ) -> dict[str, ScalarValue]:
        RecordWriter._check_keys(definition, values)
        return prepare_create_values(definition, values, required_fields).require()

    @staticmethod
    def _check_keys(definition: ObjectDefinition, values: dict[str, object]) -> None:
        system = {"id", "version", "created_at", "updated_at", "deleted_at"}
        relation_keys = {
            field.key
            for field in definition.fields
            if field.type in {"relation", "relation_many"}
        }
        if set(values) & relation_keys:
            fail_value("Relation fields must be changed through relation commands")
        invalid = set(values) - {field.key for field in definition.fields}
        if invalid & system:
            fail_value("System fields cannot be supplied")
        if invalid:
            fail_value(f"Unknown fields: {', '.join(sorted(invalid))}")
