"""Create the single CRM root Task and mirror its outcome and dates atomically."""

# ruff: noqa: TC001 -- Dishka resolves constructor types at runtime.
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, date, datetime, time
from typing import TYPE_CHECKING, Literal
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.orm.crm_task_roots import CrmTaskRootRepository
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.pipelines.models import Pipeline, PipelineConfiguration, Stage
from mp_crm.pipelines.store import PipelineStore
from mp_crm.presentation.calendar_values import exclusive_date_end, inclusive_date_end
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.records.codec import encode
from mp_crm.records.errors import fail_value
from mp_crm.records.models import ObjectDefinition, RecordResult, ScalarValue
from mp_crm.relations.commands import RelationMutation
from mp_crm.relations.models import RecordReference
from mp_crm.relations.task_root_membership import placing_crm_task
from mp_crm.relations.writer import RelationPlan, RelationWriter

if TYPE_CHECKING:
    from collections.abc import Generator

    from mp_crm.records.writer import RecordWriter

type Outcome = Literal["open", "success", "failure"]
_MIRRORING = ContextVar("crm_task_root_mirroring", default=frozenset[UUID]())


@contextmanager
def _mirroring(record_id: UUID) -> Generator[None]:
    token = _MIRRORING.set(_MIRRORING.get() | {record_id})
    try:
        yield
    finally:
        _MIRRORING.reset(token)


@dataclass(frozen=True, slots=True)
class RootModel:
    config: PipelineConfiguration
    pipeline: Pipeline
    stage: Stage
    fields: dict[str, str]
    date_only: bool

    @property
    def outcome(self) -> Outcome:
        if self.stage.role == "success":
            return "success"
        return "failure" if self.stage.role == "failure" else "open"


async def _owned_edge(plan: RelationPlan) -> None:
    """Only called for synthesized Task.contexts or Task.parent membership."""


class CrmTaskRoots:
    def __init__(  # noqa: PLR0913 - runtime collaborators
        self,
        store: CrmTaskRootRepository,
        pipelines: PipelineStore,
        relations: RelationRepository,
        edges: RelationWriter,
        authorization: RecordAuthorization,
        scope: RecordScope,
    ) -> None:
        self.store, self.pipelines = store, pipelines
        self.relations, self.edges = relations, edges
        self.authorization, self.scope = authorization, scope

    async def model(
        self, definition: ObjectDefinition, record: RecordResult
    ) -> RootModel | None:
        ui = entity_ui(definition)
        if not ui.tasks_enabled or not ui.schedule or not ui.task_deadline_field:
            return None
        _, config = await self.pipelines.get(definition.key)
        if not config.enabled:
            return None
        model = config.selected(record.values.get(config.pipeline_field))
        if not model.active:
            return None
        fields = {
            key: source
            for key, source in (
                ("startAt", ui.schedule.start_field),
                ("scheduledEndAt", ui.schedule.end_field),
                ("allDay", ui.schedule.all_day_field),
                ("duration", ui.schedule.duration_field),
                ("dueAt", ui.task_deadline_field),
            )
            if source
        }
        return RootModel(
            config,
            model,
            model.stage(str(record.values[config.status_field])),
            fields,
            definition.field(ui.schedule.start_field).type == "date",
        )

    async def _edge(
        self, task: RecordResult, key: str, target: RecordReference, actor: UUID | None
    ) -> RecordResult:
        endpoint = await self.relations.endpoint(
            "Task", key, RecordReference("Task", task.id), reverse=False
        )
        with placing_crm_task(task.id):
            change = await self.edges.execute(
                RelationMutation(
                    endpoint,
                    task.version,
                    "link" if key == "contexts" else "set",
                    target,
                    actor_id=actor,
                ),
                _owned_edge,
            )
        return change.anchor

    async def ensure(
        self,
        writer: RecordWriter,
        definition: ObjectDefinition,
        source: RecordResult,
        actor: UUID | None,
        *,
        initialize: bool = False,
    ) -> RecordResult | None:
        model = await self.model(definition, source)
        if model is None or source.id in _MIRRORING.get():
            return None
        ref = RecordReference(definition.key, source.id)
        with _mirroring(source.id):
            task_id = await self.store.task_id(source.id)
            values = {
                key: _task_value(
                    source.values.get(field), inclusive_end=key == "scheduledEndAt"
                )
                for key, field in model.fields.items()
            }
            if model.date_only:
                values["allDay"] = True
            values["name"] = str(
                source.values.get(definition.title_field) or definition.key
            )
            values["completed"] = model.outcome != "open"
            if task_id is None:
                stamp = (
                    await self.store.completed_at(
                        ref, model.pipeline.id, model.stage.id
                    )
                    if model.outcome == "success"
                    else None
                )
                if (
                    initialize
                    and stamp is not None
                    and not values.get("startAt")
                    and not values.get("scheduledEndAt")
                ):
                    values.update(
                        startAt=_task_value(
                            source.created_at.date()
                            if model.date_only
                            else source.created_at
                        ),
                        scheduledEndAt=_task_value(
                            stamp.date() if model.date_only else stamp,
                            inclusive_end=True,
                        ),
                    )
                task = await writer.create(
                    "Task", values, actor_id=actor, root_initial=(model.outcome, stamp)
                )
                await self.store.bind(ref, task.id)
                task = await self._edge(task, "contexts", ref, actor)
                for child in await self.store.direct_children(ref, task.id):
                    await self._edge(
                        await self.relations.record(
                            RecordReference("Task", child), lock=True
                        ),
                        "parent",
                        RecordReference("Task", task.id),
                        actor,
                    )
            else:
                task = await self.relations.record(
                    RecordReference("Task", task_id), lock=True
                )
                patch = {
                    k: v for k, v in values.items() if v != encode(task.values.get(k))
                }
                if task.values.get("taskOutcome") != model.outcome:
                    patch["completed"] = values["completed"]
                if patch:
                    task = await writer.update(
                        "Task",
                        task.id,
                        task.version,
                        patch,
                        actor_id=actor,
                        root_outcome=model.outcome,
                    )
            # Child rollups can expand the initialized interval.
            task = await self.relations.record(RecordReference("Task", task.id))
            await self._mirror_dates(writer, definition, source, model, task, actor)
            return task

    async def _mirror_dates(  # noqa: PLR0913 - one source/target mutation
        self,
        writer: RecordWriter,
        definition: ObjectDefinition,
        source: RecordResult,
        model: RootModel,
        task: RecordResult,
        actor: UUID | None,
    ) -> RecordResult:
        if model.date_only and task.values.get("allDay") is False:
            fail_value("A date-only CRM schedule requires an all-day task")
        dates: dict[str, object] = {}
        for key, field in model.fields.items():
            value = task.values.get(key)
            if isinstance(value, datetime) and definition.field(field).type == "date":
                if value.time() != time.min:
                    fail_value(
                        "A date-only CRM field cannot store a timed task boundary"
                    )
                value = (
                    inclusive_date_end(value.date())
                    if key == "scheduledEndAt"
                    else value.date()
                )
            encoded = encode(value)
            if encoded != encode(source.values.get(field)):
                dates[field] = encoded
        if dates:
            return await writer.update(
                definition.key, source.id, source.version, dates, actor_id=actor
            )
        return source

    async def target_stage(
        self, source: RecordResult, model: RootModel, outcome: Outcome
    ) -> Stage:
        if outcome != "open":
            return next(
                stage for stage in model.pipeline.stages if stage.role == outcome
            )
        if model.outcome == "open":
            return model.stage
        targets = await self.pipelines.reopen_targets(
            source.object_key, source, model.pipeline, model.config
        )
        return next(stage for stage in model.pipeline.stages if stage.id == targets[-1])

    async def from_task(
        self,
        writer: RecordWriter,
        task: RecordResult,
        before: RecordResult | None,
        actor: UUID | None,
    ) -> None:
        if not task.values.get("isCrmRoot"):
            return
        if before and not any(
            task.values.get(key) != before.values.get(key)
            for key in (
                "startAt",
                "scheduledEndAt",
                "dueAt",
                "allDay",
                "duration",
                "completed",
            )
        ):
            return
        ref = await self.store.source(task.id)
        if ref is None or ref.record_id in _MIRRORING.get():
            return
        source = await self.relations.record(ref, lock=True)
        definition = await self.store.registry.get(
            self.store.uow.session, ref.object_key
        )
        model = await self.model(definition, source)
        if model is None:
            return
        if before is None:
            # A trusted parent rollup already passed the hierarchy's visibility rules.
            with _mirroring(source.id):
                await self._mirror_dates(writer, definition, source, model, task, actor)
            return
        if actor is None:
            raise AccessDeniedError
        decision = await self.authorization.resolve(actor, ref.object_key)
        await self.scope.require(decision, source.id, "update")
        with _mirroring(source.id):
            if task.values.get("completed") != before.values.get("completed"):
                outcome: Outcome = "success" if task.values.get("completed") else "open"
                stage = await self.target_stage(source, model, outcome)
                patch: dict[str, object] = {model.config.status_field: stage.key}
                decision.validate_values(patch, "update")
                source = await writer.update(
                    ref.object_key, source.id, source.version, patch, actor_id=actor
                )
            if any(
                task.values.get(key) != before.values.get(key)
                and not decision.field_writable(field, "update")
                for key, field in model.fields.items()
            ):
                raise AccessDeniedError
            await self._mirror_dates(writer, definition, source, model, task, actor)

    async def after_saved(
        self,
        writer: RecordWriter,
        definition: ObjectDefinition,
        before: RecordResult | None,
        after: RecordResult,
        actor: UUID | None,
    ) -> RecordResult:
        if after.object_key == "Task":
            await self.from_task(writer, after, before, actor)
        elif any(
            field.config.get("pipelineRole") == "status" for field in definition.fields
        ):
            await self.ensure(writer, definition, after, actor)
        await self.flush_dates(writer, actor)
        if (
            after.object_key != "Task"
            and definition.key not in {"User", "Role", "Group"}
            and (ui := entity_ui(definition)).tasks_enabled
            and ui.task_deadline_field
        ):
            return await self.relations.record(
                RecordReference(after.object_key, after.id)
            )
        return after

    async def flush_dates(self, writer: RecordWriter, actor: UUID | None) -> None:
        for task_id, ref in await self.store.pending_roots():
            if ref.record_id not in _MIRRORING.get():
                task = await self.relations.record(RecordReference("Task", task_id))
                await self.from_task(writer, task, None, actor)

    async def publish(
        self,
        writer: RecordWriter,
        definitions: tuple[ObjectDefinition, ...],
        actor: UUID,
    ) -> None:
        for candidate in definitions:
            definition = await self.store.registry.get(
                self.store.uow.session, candidate.key
            )
            ui = entity_ui(definition)
            if not ui.tasks_enabled or not ui.task_deadline_field:
                continue
            _, config = await self.pipelines.get(definition.key)
            if not config.enabled:
                continue
            after = None
            while after := await self.backfill_page(writer, definition, actor, after):
                pass

    async def backfill_page(
        self,
        writer: RecordWriter,
        definition: ObjectDefinition,
        actor: UUID | None,
        after: UUID | None,
    ) -> UUID | None:
        ids = await self.store.source_page(definition.id, after)
        for identity in ids:
            source = await self.relations.record(
                RecordReference(definition.key, identity), lock=True
            )
            await self.ensure(writer, definition, source, actor, initialize=True)
        return ids[-1] if ids else None


def _task_value(value: ScalarValue, *, inclusive_end: bool = False) -> object:
    if isinstance(value, date) and not isinstance(value, datetime):
        if inclusive_end:
            value = exclusive_date_end(value)
        return (
            datetime.combine(value, time.min, tzinfo=UTC)
            .isoformat()
            .replace("+00:00", "Z")
        )
    return encode(value)
