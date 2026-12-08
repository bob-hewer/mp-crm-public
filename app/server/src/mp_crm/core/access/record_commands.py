"Authorized, revision-fenced record application commands."

import hashlib
from dataclasses import replace
from datetime import datetime
from typing import Literal, cast
from uuid import UUID, uuid4

from mp_crm.calculations.calendar_fields import calendar_fields
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_command_ports import RecordCommandPorts
from mp_crm.core.access.record_requests import (
    RecordBatchPatch,
    RecordCreate,
    RecordPatch,
    RecordVersionChange,
    RelatedDraft,
)
from mp_crm.core.access.record_values import (
    RelationValueChange,
    creation_candidate,
    split_record_values,
)
from mp_crm.core.access.related_drafts import (
    prepare_related_creation,
    require_draft_gate,
)
from mp_crm.core.execution.context import current_context
from mp_crm.core.execution.json_codec import record_json
from mp_crm.core.execution.task_repeat_scheduler import task_timestamp
from mp_crm.core.identity.validation import validate_version
from mp_crm.options.errors import OptionUnavailableError
from mp_crm.orm.task_wip import wip_candidate
from mp_crm.pipelines.errors import PipelineRequirementsError
from mp_crm.pipelines.runtime import PipelinePreparation
from mp_crm.records.codec import decode
from mp_crm.records.errors import (
    LocalizedValidationError,
    RecordFieldsValidationError,
    RelatedDraftValidationError,
    RequiredFieldError,
    ValidationRuleError,
    fail_conflict,
    fail_value,
)
from mp_crm.records.models import RecordResult
from mp_crm.records.resource_booking import (
    resource_creation_defaults,
    writing_reservations,
)
from mp_crm.records.serialization import record_payload
from mp_crm.records.task_placement import PLACEMENT_FIELDS, TaskPlacement

MAX_IDEMPOTENCY_KEY_LENGTH = 128


class AuthorizedRecordCommands:
    def __init__(self, ports: RecordCommandPorts) -> None:
        self._booking_completion = ports.booking_completion
        self._board_bookings = ports.reservations.commands(self)
        self._task_reminders = ports.task_reminders
        self._uow = ports.uow
        self._authorization = ports.authorization
        self._writer = ports.writer
        self._scope = ports.scope
        self._relations = ports.relations
        self._calculations = ports.calculations
        self._replays = ports.replays
        self._repeats = ports.repeats
        self._deadline_jobs = ports.deadline_jobs
        self._board_transitions = ports.board_transitions

    async def reserve_generated_draft(
        self, actor_id: UUID, object_key: str, record_id: UUID, model_revision: str
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(actor_id, object_key)
            decision.validate_values({}, "create")
            require_model_revision(decision, model_revision)
            values, numbers = await self._writer.reserve_generated_draft(
                decision.definition, record_id, actor_id
            )
            return {
                "values": {
                    key: value
                    for key, value in values.items()
                    if decision.field_readable(key)
                },
                "expressionNumbers": {
                    key: value
                    for key, value in numbers.items()
                    if decision.field_readable(key)
                },
            }

        return await self._uow.execute(operation)

    async def discard_generated_draft(
        self, actor_id: UUID, object_key: str, record_id: UUID
    ) -> None:
        async def operation() -> None:
            decision = await self._authorization.resolve(actor_id, object_key)
            await self._writer.discard_generated_draft(
                decision.definition, record_id, actor_id
            )

        await self._uow.execute(operation)

    async def create(
        self,
        actor_id: UUID,
        object_key: str,
        command: RecordCreate,
        *,
        imported_timestamps: tuple[datetime | None, datetime | None] | None = None,
    ) -> RecordResult:
        async def operation() -> RecordResult:
            decision = await self._authorization.resolve(actor_id, object_key)
            require_model_revision(decision, command.model_revision)
            initial_values = dict(command.values)
            owner = decision.definition.owner_field
            # Empty and omitted owners both use the internal self-assignment path.
            # Explicit assignees still pass the normal field and assign guards.
            if owner is not None and initial_values.get(owner) is None:
                initial_values.pop(owner, None)
            self._validate_input(decision, command, initial_values, "create")
            replay_key = self._idempotency_key(command.idempotency_key)
            request_hash = self._create_hash(decision, command, imported_timestamps)
            if replay_key is not None:
                await self._replays.lock(actor_id, "record.create", replay_key)
                replay = await self._replays.get(actor_id, "record.create", replay_key)
                if replay is not None:
                    if replay[0] != request_hash:
                        fail_conflict(
                            "Idempotency key was already used for another request"
                        )
                    replay_record = self._record_from_payload(decision, replay[1])
                    await self._scope.require(decision, replay_record.id, "create")
                    return replay_record
            record_id = command.record_id or uuid4()
            staged = prepare_related_creation(
                decision, record_id, initial_values, command.related_drafts
            )
            initial_values = staged.parent_values
            initial_values, pipeline, placement_fields = await self._creation_input(
                decision, initial_values, actor_id, command.time_zone, record_id
            )
            values = split_record_values(
                decision.definition, initial_values, creating=True
            )
            record = await self._writer.create(
                object_key,
                values.scalars,
                actor_id=actor_id,
                title_locale=command.title_locale,
                candidate_values=creation_candidate(
                    decision, initial_values, actor_id, record_id
                ),
                record_id=record_id,
                pipeline_preparation=pipeline,
                required_fields=self._required_create_fields(decision),
                imported_timestamps=imported_timestamps,
            )
            if decision.definition.owner_field not in values.relations:
                record = await self._relations.initialize_owner(actor_id, record)
            record = await self._relations.initialize_record_values(
                RelationValueChange(
                    actor_id,
                    decision,
                    record,
                    values.relations,
                    "create",
                    record.version,
                ),
                command.crm_object,
            )
            # Check the final owner/group after relation initialization. A denied
            # candidate rolls back the record and relations in this same unit of work.
            await self._scope.require(decision, record.id, "create")
            record = await self._scope.require(decision, record.id, "read")
            record = await self._place_created_task(
                actor_id, decision, record, command, placement_fields
            )
            if command.task_reminders:
                await self._task_reminders.apply(
                    actor_id,
                    decision,
                    record,
                    command.task_reminders,
                    current=None,
                )
            if staged.children:
                require_draft_gate(decision, record, staged.children)
                await self._create_children(actor_id, command, staged.children)
                record = await self._scope.require(decision, record.id, "read")
            result = await self._project(decision, record)
            if replay_key is not None:
                await self._replays.save(
                    actor_id,
                    "record.create",
                    replay_key,
                    request_hash,
                    record_payload(result),
                )
            return result

        return await self._uow.execute(operation)

    async def _create_children(
        self, actor_id: UUID, parent: RecordCreate, children: list[RelatedDraft]
    ) -> None:
        for child in children:
            try:
                # Nested commands join the outer UoW and retain their normal schema,
                # permissions, calculation, reservation and publication checks.
                await self.create(
                    actor_id,
                    child.object_key,
                    RecordCreate(
                        child.model_revision,
                        child.values,
                        time_zone=parent.time_zone,
                        title_locale=parent.title_locale,
                        record_id=child.record_id,
                    ),
                )
            except (OptionUnavailableError, PipelineRequirementsError) as error:
                error.details["relatedDraft"] = {
                    "fieldKey": child.field_key,
                    "objectKey": child.object_key,
                    "recordId": str(child.record_id),
                }
                raise
            except (
                RecordFieldsValidationError,
                RequiredFieldError,
                ValidationRuleError,
                LocalizedValidationError,
            ) as error:
                failures = (
                    error.errors
                    if isinstance(error, RecordFieldsValidationError)
                    else (error,)
                )
                raise RelatedDraftValidationError(
                    failures, child.field_key, child.object_key, child.record_id
                ) from error

    @staticmethod
    def _validate_input(
        decision: RecordDecision,
        command: RecordCreate | RecordPatch | RecordBatchPatch,
        values: dict[str, object],
        action: Literal["create", "update"],
    ) -> None:
        decision.validate_values(values, action)
        if command.on_authorized is not None:
            command.on_authorized(decision)

    async def validate_import_create(
        self, actor_id: UUID, decision: RecordDecision, command: RecordCreate
    ) -> None:
        """Validate already-mapped fields before publishing any new import fields."""
        require_model_revision(decision, command.model_revision)
        decision.validate_values(command.values, "create")
        record_id = command.record_id or uuid4()
        values, pipeline, _ = await self._creation_input(
            decision, command.values, actor_id, command.time_zone, record_id
        )
        scalars = split_record_values(
            decision.definition, values, creating=True
        ).scalars
        await self._writer.validate_create(
            decision.definition,
            scalars,
            actor_id=actor_id,
            title_locale=command.title_locale,
            required_fields=self._required_create_fields(decision),
            draft=creation_candidate(decision, values, actor_id, record_id),
            pipeline=pipeline,
        )

    async def _creation_input(
        self,
        decision: RecordDecision,
        values: dict[str, object],
        actor_id: UUID,
        time_zone: str,
        record_id: UUID,
    ) -> tuple[dict[str, object], PipelinePreparation | None, dict[str, object]]:
        definition = decision.definition
        values = dict(values)
        placement = {
            key: values.pop(key)
            for key in values.keys()
            & (PLACEMENT_FIELDS if definition.key == "Task" else set())
        }
        values = calendar_fields(definition, {}, values, time_zone)
        decision.validate_values(values, "create")
        values = resource_creation_defaults(definition.key, values)
        pipeline = await self._writer.pipeline_preparation(
            actor_id,
            definition,
            None,
            values,
            time_zone,
            creation_candidate(decision, values, actor_id, record_id),
        )
        return (
            (pipeline.values if pipeline is not None else values),
            pipeline,
            placement,
        )

    @staticmethod
    def _required_create_fields(decision: RecordDecision) -> frozenset[str]:
        return frozenset(
            field.key
            for field in decision.definition.fields
            if decision.field_writable(field.key, "create")
            and field.potentially_editable
        )

    async def create_imported(
        self,
        actor_id: UUID,
        object_key: str,
        command: RecordCreate,
        dates: tuple[datetime | None, datetime | None],
    ) -> None:
        async def operation() -> None:
            row = await self.create(
                actor_id, object_key, command, imported_timestamps=dates
            )
            if any(dates):
                decision = await self._authorization.resolve(actor_id, object_key)
                await self._writer.import_timestamps(decision.definition, row.id, dates)

        await self._uow.execute(operation)

    async def _place_created_task(
        self,
        actor_id: UUID,
        decision: RecordDecision,
        record: RecordResult,
        command: RecordCreate,
        placement_fields: dict[str, object],
    ) -> RecordResult:
        if record.object_key != "Task" or not (
            placement_fields
            or command.crm_object
            or any(command.values.get(k) for k in ("lists", "parent", "contexts"))
        ):
            return record
        change = await self._board_transitions.creation(
            decision,
            record,
            placement_fields,
            command.time_zone,
            has_parent=bool(command.values.get("parent")),
        )
        if change is not None:
            placement = (
                change if isinstance(change, TaskPlacement) else change.placement
            )
            effects = {} if isinstance(change, TaskPlacement) else change.values
            updated = await self._apply_patch(
                actor_id,
                "Task",
                record.id,
                RecordPatch(
                    record.version,
                    command.model_revision,
                    {**effects, **placement.values()},
                    command.time_zone,
                    command.title_locale,
                ),
                action="create",
                task_placement=placement,
            )
            if not isinstance(change, TaskPlacement):
                await self._board_transitions.saved(change, actor_id, record, updated)
            record = await self._scope.require(decision, updated.id, "read")

        return record

    async def update(  # noqa: PLR0913 - public patch and trusted task placement
        self,
        actor_id: UUID,
        object_key: str,
        record_id: UUID,
        command: RecordPatch,
        *,
        force_version_bump: bool = False,
        task_placement: TaskPlacement | None = None,
    ) -> RecordResult:
        return await self._apply_patch(
            actor_id,
            object_key,
            record_id,
            command,
            action="update",
            force_version_bump=force_version_bump,
            task_placement=task_placement,
        )

    async def _apply_patch(  # noqa: PLR0913 - public patch and trusted task placement
        self,
        actor_id: UUID,
        object_key: str,
        record_id: UUID,
        command: RecordPatch,
        *,
        action: Literal["create", "update"],
        selection_fenced: bool = False,
        force_version_bump: bool = False,
        task_placement: TaskPlacement | None = None,
    ) -> RecordResult:
        async def operation() -> RecordResult:
            validate_version(command.expected_version)
            decision = await self._authorization.resolve(actor_id, object_key)
            require_model_revision(decision, command.model_revision)
            self._validate_input(decision, command, command.values, action)
            synchronize, board = await self._board_transitions.patch_context(
                decision, record_id, command.values, task_placement
            )
            current = await self._scope.require(decision, record_id, action, lock=True)
            # Batch entry already fenced all submitted versions in this transaction.
            # An inverse relation on an earlier row can have advanced this locked row.
            expected = current.version if selection_fenced else command.expected_version
            version = await self._writer.editing_version(
                actor_id, current, command.values, expected
            )
            candidate_values = await self._relations.expand_record_deltas(
                decision, current, command.values
            )
            expanded = calendar_fields(
                decision.definition, current.values, candidate_values, command.time_zone
            )
            decision.validate_values(expanded, action)
            completion = (
                await self._board_transitions.completion(
                    decision, current, board, expanded, command.time_zone
                )
                if synchronize
                else None
            )
            if completion:
                expanded = {**completion.values, **completion.placement.values()}
            await self._booking_completion.confirm(
                actor_id,
                record_id,
                requested=command.release_future_reservations,
                closing=object_key == "Task" and expanded.get("completed") is True,
            )
            pipeline = await self._writer.pipeline_preparation(
                actor_id, decision.definition, current, expanded, command.time_zone
            )
            if pipeline is not None:
                expanded = pipeline.values
            values = split_record_values(decision.definition, expanded, creating=False)
            for field, value in command.values.items():
                if (
                    decision.definition.field(field).type == "relation_many"
                    and isinstance(value, dict)
                    and values.relations.get(field) == candidate_values.get(field)
                ):
                    # Rules/options see effective arrays; a pipeline may replace
                    # one deliberately. Otherwise keep the explicit delta through
                    # the final locked application instead of replacing unseen IDs.
                    values.relations[field] = value
            option_context = await self._writer.option_context(
                actor_id, decision.definition, current, expanded
            )
            with wip_candidate(record_id, expanded):
                relation_change = await self._relations.replace_record_values(
                    RelationValueChange(
                        actor_id,
                        decision,
                        current,
                        values.relations,
                        action,
                        version,
                    )
                )
            updated = await self._writer.update(
                object_key,
                record_id,
                version,
                values.scalars,
                force_version_bump=relation_change.changed or force_version_bump,
                time_zone=command.time_zone,
                milestones=command.milestones,
                task_placement=completion.placement if completion else task_placement,
                actor_id=actor_id,
                title_locale=command.title_locale,
                candidate_values=expanded,
                option_context=option_context,
                edited_relations=relation_change.changed_fields,
                pipeline_preparation=pipeline,
            )
            updated = await self._sync_board_booking(
                decision, actor_id, current, updated
            )
            if completion:
                await self._board_transitions.saved(
                    completion, actor_id, current, updated
                )
            await self._writer.editing_finished(updated, command.values)
            if object_key == "Task":
                due = task_timestamp(updated, "dueAt")
                if task_timestamp(current, "dueAt") != due:
                    await self._deadline_jobs.reschedule(updated.id, due)
                start, end = (
                    task_timestamp(updated, "startAt"),
                    task_timestamp(updated, "scheduledEndAt"),
                )
                if (start, end) != (
                    task_timestamp(current, "startAt"),
                    task_timestamp(current, "scheduledEndAt"),
                ):
                    await self._deadline_jobs.reschedule_interval(
                        updated.id, start, end
                    )
                await self._repeats.completion_changed(current, updated)
            return await self._project(decision, updated)

        return await self._uow.execute(operation)

    async def _sync_board_booking(
        self,
        decision: RecordDecision,
        actor_id: UUID,
        current: RecordResult,
        updated: RecordResult,
    ) -> RecordResult:
        if (
            current.object_key == "Task"
            and not writing_reservations()
            and any(
                current.values.get(field) != updated.values.get(field)
                for field in ("boardId", "startAt", "scheduledEndAt")
            )
        ):
            await self._board_bookings.sync_board(
                actor_id, updated, current.values.get("boardId")
            )
            return await self._scope.require(decision, updated.id, "read")
        return updated

    async def update_many(
        self, actor_id: UUID, object_key: str, command: RecordBatchPatch
    ) -> int:
        async def operation() -> int:
            records = sorted(command.records)
            if not records or len({key for key, _ in records}) != len(records):
                fail_value("Update requires a nonempty selection of unique records")
            if not command.values:
                fail_value("Update requires at least one field")
            decision = await self._authorization.resolve(actor_id, object_key)
            require_model_revision(decision, command.model_revision)
            decision.require("update")
            self._validate_input(decision, command, command.values, "update")
            for _, expected in records:
                validate_version(expected)
            await self._scope.fence_versions(decision, records, "update")
            for key, expected in records:
                await self._apply_patch(
                    actor_id,
                    object_key,
                    key,
                    RecordPatch(
                        expected,
                        command.model_revision,
                        command.values,
                        command.time_zone,
                        command.title_locale,
                    ),
                    action="update",
                    selection_fenced=True,
                )
            return len(records)

        return await self._uow.execute(operation)

    async def delete_many(
        self,
        actor_id: UUID,
        object_key: str,
        records: tuple[tuple[UUID, int], ...],
        model_revision: str,
    ) -> None:
        async def operation() -> None:
            if not records or len({item[0] for item in records}) != len(records):
                fail_value("Delete requires a nonempty selection of unique records")
            decision = await self._authorization.resolve(actor_id, object_key)
            require_model_revision(decision, model_revision)
            decision.require("delete")
            for _, expected_version in records:
                validate_version(expected_version)
            await self._scope.fence_versions(
                decision, sorted(records), "delete", archived=True
            )
            # The initial versions above fence the whole batch. Deleting one selected
            # row may legitimately increment another selected row via inverse links.
            for record_id, _ in sorted(records):
                current = await self._scope.require(
                    decision, record_id, "delete", archived=True, lock=True
                )
                await self._writer.delete(
                    object_key, record_id, current.version, actor_id=actor_id
                )
                if object_key == "Task":
                    await self._repeats.cancel(record_id)

        await self._uow.execute(operation)

    async def delete(
        self,
        actor_id: UUID,
        object_key: str,
        record_id: UUID,
        command: RecordVersionChange,
    ) -> None:
        async def operation() -> None:
            validate_version(command.expected_version)
            decision = await self._authorization.resolve(actor_id, object_key)
            require_model_revision(decision, command.model_revision)
            decision.require("delete")
            await self._scope.require(
                decision, record_id, "delete", archived=True, lock=True
            )
            await self._writer.delete(
                object_key, record_id, command.expected_version, actor_id=actor_id
            )
            if object_key == "Task":
                await self._repeats.cancel(record_id)

        await self._uow.execute(operation)

    async def archive(
        self,
        actor_id: UUID,
        object_key: str,
        record_id: UUID,
        command: RecordVersionChange,
    ) -> RecordResult:
        async def operation() -> RecordResult:
            validate_version(command.expected_version)
            decision = await self._authorization.resolve(actor_id, object_key)
            require_model_revision(decision, command.model_revision)
            decision.require("read")
            decision.require("archive")
            await self._scope.require(
                decision, record_id, "archive", archived=True, lock=True
            )
            archived = await self._writer.archive(
                object_key, record_id, command.expected_version, actor_id=actor_id
            )
            if object_key == "Task":
                await self._repeats.cancel(record_id)
            return await self._project(decision, archived)

        return await self._uow.execute(operation)

    async def purge_trash(
        self,
        actor_id: UUID,
        object_key: str,
        model_revision: str,
        *,
        target: tuple[UUID, int] | None = None,
    ) -> int:
        async def operation() -> int:
            decision = await self._authorization.resolve(actor_id, object_key)
            if not decision.administrator:
                raise AccessDeniedError
            decision.require("read")
            decision.require("delete")
            require_model_revision(decision, model_revision)
            return await self._writer.purge_trash(
                decision.definition, decision.selection("read", "delete"), target
            )

        return await self._uow.execute(operation)

    async def restore(
        self,
        actor_id: UUID,
        object_key: str,
        record_id: UUID,
        command: RecordVersionChange,
    ) -> RecordResult:
        async def operation() -> RecordResult:
            validate_version(command.expected_version)
            decision = await self._authorization.resolve(actor_id, object_key)
            require_model_revision(decision, command.model_revision)
            decision.require("read")
            decision.require("restore")
            await self._scope.require(
                decision, record_id, "restore", archived=True, lock=True
            )
            return await self._project(
                decision,
                await self._writer.restore(
                    object_key,
                    record_id,
                    command.expected_version,
                    actor_id=actor_id,
                ),
            )

        return await self._uow.execute(operation)

    async def _project(
        self, decision: RecordDecision, record: RecordResult
    ) -> RecordResult:
        projected = await self._calculations.project(decision, record)
        return replace(projected, model_revision=decision.model_revision)

    @staticmethod
    def _idempotency_key(value: str | None) -> str | None:
        if value is None:
            return None
        key = value.strip()
        if (
            not 1 <= len(key) <= MAX_IDEMPOTENCY_KEY_LENGTH
            or not key.isascii()
            or not key.isprintable()
        ):
            fail_value("Idempotency-Key must be 1 to 128 printable ASCII characters")
        return key

    @staticmethod
    def _create_hash(
        decision: RecordDecision,
        command: RecordCreate,
        timestamps: tuple[datetime | None, datetime | None] | None = None,
    ) -> str:
        request: dict[str, object] = {
            "objectKey": decision.definition.key,
            "modelRevision": command.model_revision,
            "policyRevision": decision.policy.revision,
            "execution": current_context().semantic_payload(),
            "values": command.values,
        }
        if command.related_drafts:
            request["relatedDrafts"] = [
                draft.payload() for draft in command.related_drafts
            ]
        if command.task_reminders:
            request["taskReminders"] = [
                rule.model_dump(mode="json", by_alias=True)
                for rule in command.task_reminders
            ]
        if command.record_id is not None:
            request["recordId"] = str(command.record_id)
        if command.crm_object is not None:
            request["crmObject"] = command.crm_object
        if command.time_zone != "UTC":
            request["timeZone"] = command.time_zone
        if command.title_locale != "en":
            request["titleLocale"] = command.title_locale
        if timestamps is not None and any(timestamps):
            request["importedTimestamps"] = [
                value.isoformat() if value is not None else None for value in timestamps
            ]
        encoded = record_json(request)
        return hashlib.sha256(encoded.encode()).hexdigest()

    @staticmethod
    def _record_from_payload(
        decision: RecordDecision, payload: dict[str, object]
    ) -> RecordResult:
        values = cast("dict[str, object]", payload["values"])
        created = datetime.fromisoformat(str(payload["createdAt"]))
        updated = datetime.fromisoformat(str(payload["updatedAt"]))
        deleted_raw = payload["deletedAt"]
        deleted = (
            None if deleted_raw is None else datetime.fromisoformat(str(deleted_raw))
        )
        result = RecordResult(
            str(payload["objectKey"]),
            UUID(str(payload["id"])),
            int(cast("int", payload["version"])),
            created,
            updated,
            deleted,
            {
                key: decode(decision.definition.field(key), value)
                for key, value in values.items()
            },
            str(payload["modelRevision"]),
            None
            if payload.get("createdBy") is None
            else UUID(str(payload["createdBy"])),
            None
            if payload.get("updatedBy") is None
            else UUID(str(payload["updatedBy"])),
            expression_numbers=cast(
                "dict[str, str | None]", payload.get("expressionNumbers", {})
            ),
        )
        return decision.public_record(result)
