"""Transition invariants at the common writer boundary, inside the record UoW."""

import hashlib
import json
from dataclasses import dataclass, replace
from dataclasses import field as data_field
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from mp_crm.calculations.calendar_fields import calendar_fields
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.fields.value_presence import is_empty_value
from mp_crm.pipelines.effects import entry_effects
from mp_crm.pipelines.errors import PipelineRequirementsError
from mp_crm.pipelines.models import (
    Pipeline,
    PipelineConfiguration,
    Requirements,
    Stage,
    Transition,
)
from mp_crm.pipelines.store import PipelineStore
from mp_crm.records.codec import decode, encode
from mp_crm.records.condition_evaluator import ConditionEvaluator
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.filter_matcher import ConditionContext, matches_filters
from mp_crm.records.filters import DynamicFilter, iter_filters, parse_filters
from mp_crm.records.models import ObjectDefinition, RecordResult, ScalarValue
from mp_crm.records.projection import RecordProjection
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.serialization import record_payload
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import RelationReplacement, replacement_from_value


def missing(
    requirements: tuple[Requirements, ...],
    definition: ObjectDefinition,
    values: dict[str, object],
    context: ConditionContext,
) -> tuple[list[str], list[dict[str, object]]]:
    fields = sorted(
        {
            key
            for item in requirements
            for key in item.required_fields
            if is_empty_value(values.get(key))
        }
    )
    conditions = [
        condition
        for item in requirements
        for condition in item.conditions or []
        if not matches_filters(
            parse_filters([condition], definition), values, definition, context
        )
    ]
    return fields, conditions


def relation_drafts(
    decision: RecordDecision, values: dict[str, object]
) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, raw in values.items():
        if decision.graph is None:
            continue
        relation = decision.graph.endpoint(decision.definition.key, key)
        reverse = (
            relation.source.key != decision.definition.key
            or relation.spec.source_field != key
        )
        target = relation.source.key if reverse else relation.spec.target
        items = raw if is_object_array(raw) else [] if raw is None else [raw]
        normalized = [
            item if is_string_object(item) else {"objectKey": target, "recordId": item}
            for item in items
        ]
        result[key] = (
            normalized
            if decision.definition.field(key).type == "relation_many"
            else next(iter(normalized), None)
        )
    return result


def entry_timestamp(current: RecordResult | None, field: str) -> str:
    now = datetime.now(UTC)
    previous = current.values.get(field) if current else None
    if isinstance(previous, datetime):
        now = max(now, previous + timedelta(microseconds=1))
    return now.isoformat()


def condition_inputs(
    decision: RecordDecision, conditions: list[dict[str, object]], *, creating: bool
) -> set[str]:
    keys: set[str] = set()
    for raw in conditions:
        for item in iter_filters(parse_filters([raw], decision.definition)):
            field = decision.definition.field(item.field)
            keys.update(
                key
                for object_key, key in field.dependencies
                if object_key == decision.definition.key
            )
            keys.add(item.field)
    return {
        key
        for key in keys
        if decision.field_readable(key)
        and decision.field_writable(key, "create" if creating else "update")
        and decision.definition.field(key).potentially_editable
    }


@dataclass(frozen=True, slots=True)
class PipelinePreparation:
    values: dict[str, object]
    effect_values: dict[str, object]
    object_key: str
    record_id: UUID | None
    version: int | None
    actor: UUID | None
    configuration_revision: int
    model_revision: str
    content_revision: str = data_field(init=False)

    def __post_init__(self) -> None:
        object.__setattr__(self, "content_revision", self.content_digest())

    def content_digest(self) -> str:
        raw = json.dumps((self.values, self.effect_values), sort_keys=True, default=str)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()


class PipelineRuntime:
    def __init__(  # noqa: PLR0913 - shared policy, data and calculation dependencies
        self,
        store: PipelineStore,
        authorization: RecordAuthorization,
        changes: IChangeRecorder,
        reader: RecordReader,
        registry: Registry,
        calculations: ICalculationRuntime,
    ) -> None:
        self.store, self.authorization, self.changes = store, authorization, changes
        self.reader = reader
        self.registry = registry
        self.calculations = calculations

    async def preparation(  # noqa: PLR0913 - one full candidate and operation clock
        self,
        definition: ObjectDefinition,
        values: dict[str, object],
        current: RecordResult | None,
        actor: UUID | None,
        draft: dict[str, object] | None = None,
        time_zone: str = "UTC",
    ) -> PipelinePreparation:
        revision, config = await self.store.get(definition.key)
        decision = (
            await self.authorization.resolve(actor, definition.key)
            if actor is not None and config.pipelines
            else None
        )
        model_revision = decision.model_revision if decision else definition.snapshot

        def prepared(
            values: dict[str, object], effects: dict[str, object]
        ) -> PipelinePreparation:
            return PipelinePreparation(
                values,
                effects,
                definition.key,
                current.id if current else None,
                current.version if current else None,
                actor,
                revision,
                model_revision,
            )

        if not config.pipelines:
            return prepared(values, {})
        patch = dict(values)
        if any(
            key in patch for key in (config.entered_at_field, config.duration_field)
        ):
            fail_value("Pipeline time fields are maintained by stage transitions")
        selected = (
            patch.get(config.pipeline_field)
            if current is None
            else current.values.get(config.pipeline_field)
        )
        pipeline = config.default if selected is None else config.selected(selected)
        _require_same_pipeline(patch, current, config, selected)
        if not config.enabled:
            _paused_stage(patch, current, config, pipeline)
            return prepared(patch, {})
        if current is None:
            if not pipeline.active:
                fail_value("Selected pipeline is inactive")
            patch[config.pipeline_field] = str(pipeline.id)
            patch.setdefault(config.status_field, pipeline.start.key)
        target = pipeline.stage(
            str(
                patch.get(
                    config.status_field,
                    current.values.get(config.status_field)
                    if current
                    else pipeline.start.key,
                )
            )
        )
        previous = (
            pipeline.stage(str(current.values[config.status_field]))
            if current
            else None
        )
        transition = await self._transition(pipeline, previous, target, current, config)
        # A stage's broad invariants also apply to unrelated edits while in it.
        requirements: tuple[Requirements, ...] = (
            (target,) if transition is None else (target, transition)
        )
        entering = current is None or (
            previous is not None and previous.id != target.id
        )
        if entering and previous is not None and previous.exit_required_fields:
            requirements = (*requirements, previous.exit_requirements)
        timestamp = (
            entry_timestamp(current, config.entered_at_field) if entering else None
        )
        effects = (
            entry_effects(
                requirements,
                definition,
                datetime.fromisoformat(timestamp),
                actor,
                time_zone,
            )
            if timestamp
            else {}
        )
        if effects:
            await self._authorize_effects(decision, definition, current, effects)
            patch.update(effects)
            patch = calendar_fields(
                definition, current.values if current else {}, patch, time_zone
            )
        candidate = {
            **(
                {key: encode(value) for key, value in current.values.items()}
                if current
                else {}
            ),
            **(draft or {}),
            **patch,
        }
        self._defaults(definition, candidate)
        await self.check_requirements(
            definition,
            pipeline.id,
            target,
            previous if entering else None,
            transition,
            requirements,
            candidate,
            current,
            actor,
        )
        if timestamp:
            patch[config.entered_at_field] = timestamp
        return prepared(patch, effects)

    async def _authorize_effects(
        self,
        decision: RecordDecision | None,
        definition: ObjectDefinition,
        current: RecordResult | None,
        effects: dict[str, object],
    ) -> None:
        if decision is None:
            raise AccessDeniedError
        decision.validate_values(effects, "create" if current is None else "update")
        if current is not None:
            await self.reader.get(
                definition.key,
                current.id,
                selection=decision.selection("read", "update"),
                projection=RecordProjection(definition.id, frozenset()),
            )

    async def _transition(
        self,
        pipeline: Pipeline,
        previous: Stage | None,
        target: Stage,
        current: RecordResult | None,
        config: PipelineConfiguration,
    ) -> Transition | None:
        if previous is None:
            if target.id != pipeline.start.id:
                fail_value("New records must start at the pipeline's initial stage")
            return None
        if previous.id == target.id:
            return None
        if current is not None and previous.role in {"success", "failure"}:
            targets = await self.store.reopen_targets(
                current.object_key, current, pipeline, config
            )
            if target.id in targets:
                return None
        transition = next(
            (
                item
                for item in pipeline.transitions
                if item.active
                and item.from_stage_id == previous.id
                and item.to_stage_id == target.id
            ),
            None,
        )
        if transition is None:
            fail_value("This pipeline transition is not available")
        return transition

    async def prepare(
        self,
        definition: ObjectDefinition,
        values: dict[str, object],
        current: RecordResult | None,
        actor: UUID | None,
        draft: dict[str, object] | None = None,
    ) -> dict[str, object]:
        return (
            await self.preparation(definition, values, current, actor, draft)
        ).values

    async def verify(
        self,
        preparation: PipelinePreparation,
        definition: ObjectDefinition,
        current: RecordResult | None,
        actor: UUID | None,
    ) -> None:
        if preparation.content_revision != preparation.content_digest():
            fail_conflict(
                "Pipeline preparation was modified; prepare the command again"
            )
        revision, config = await self.store.get(definition.key)
        decision = (
            await self.authorization.resolve(actor, definition.key)
            if actor is not None and config.pipelines
            else None
        )
        if (
            preparation.object_key,
            preparation.record_id,
            preparation.version,
            preparation.actor,
            preparation.configuration_revision,
            preparation.model_revision,
        ) != (
            definition.key,
            current.id if current else None,
            current.version if current else None,
            actor,
            revision,
            decision.model_revision if decision else definition.snapshot,
        ):
            fail_conflict(
                "Pipeline preparation changed; retry with fresh record metadata"
            )

    @staticmethod
    def _defaults(definition: ObjectDefinition, values: dict[str, object]) -> None:
        for field in definition.fields:
            if field.key not in values and field.has_default:
                values[field.key] = field.default

    async def check_requirements(  # noqa: PLR0913 - full candidate and transition policy input
        self,
        definition: ObjectDefinition,
        pipeline_id: UUID,
        stage: Stage,
        previous: Stage | None,
        transition: Transition | None,
        requirements: tuple[Requirements, ...],
        values: dict[str, object],
        current: RecordResult | None,
        actor: UUID | None,
    ) -> None:
        condition = ConditionContext(
            actor_id=actor,
            record_id=current.id if current else None,
            object_key=definition.key,
            relation_values={
                field.key: values.get(field.key)
                for field in definition.fields
                if field.type in {"relation", "relation_many"}
                and (current is None or field.key in values)
            },
        )
        fields: list[str] = []
        conditions: list[dict[str, object]] = []
        # Authorize dependencies before evaluating candidate calculations.
        if actor is not None:
            decision = await self.authorization.resolve(actor, definition.key)
            for item in requirements:
                parsed = parse_filters(item.conditions, definition)
                decision.validate_query(parsed, None)
                keys = set(item.required_fields) | {
                    entry.field for entry in iter_filters(parsed)
                }
                if any(not decision.field_readable(key) for key in keys):
                    raise AccessDeniedError
            values = await self._calculated_candidate(
                decision, values, current, requirements
            )
            relation_values = relation_drafts(
                decision, dict(condition.relation_values or {})
            )
            condition = replace(condition, relation_values=relation_values)
            values = {**values, **relation_values}
            evaluator = ConditionEvaluator(self.reader, decision, values, condition)
            fields, conditions = await self._inputs(
                requirements, definition, values, evaluator
            )
            fields = sorted(
                set(fields)
                | condition_inputs(decision, conditions, creating=current is None)
            )
            if any(
                not decision.field_writable(
                    key, "create" if current is None else "update"
                )
                for key in fields
            ):
                raise AccessDeniedError
        else:
            fields, conditions = missing(requirements, definition, values, condition)
        if fields or conditions:
            origins: dict[str, list[dict[str, str]]] = {}
            for key in fields:
                sources: list[dict[str, str]] = []
                if previous is not None and key in previous.exit_required_fields:
                    sources.append({"direction": "exit", "stage": previous.label})
                if key in stage.required_fields:
                    sources.append({"direction": "entry", "stage": stage.label})
                if sources:
                    origins[key] = sources
            raise PipelineRequirementsError(
                {
                    "fields": fields,
                    "fieldOrigins": origins,
                    "conditions": conditions,
                    "pipelineId": str(pipeline_id),
                    "stageId": str(stage.id),
                    "transitionId": str(transition.id) if transition else None,
                }
            )

    async def _calculated_candidate(
        self,
        decision: RecordDecision,
        values: dict[str, object],
        current: RecordResult | None,
        requirements: tuple[Requirements, ...],
    ) -> dict[str, object]:
        fields = {
            entry.field
            for item in requirements
            for entry in iter_filters(
                parse_filters(item.conditions, decision.definition)
            )
        }
        fields.update(
            entry.operand.path
            for item in requirements
            for entry in iter_filters(
                parse_filters(item.conditions, decision.definition)
            )
            if isinstance(entry, DynamicFilter) and entry.operand.path is not None
        )
        if not any(decision.definition.field(key).computed for key in fields):
            return values
        scalar = {
            field.key: decode(replace(field, required=False), values[field.key])
            for field in decision.definition.fields
            if field.key in values
            and not field.computed
            and field.type not in {"relation", "relation_many"}
        }
        now = datetime.now(UTC)
        row = (
            replace(current, values=scalar)
            if current
            else RecordResult(
                decision.definition.key, UUID(int=0), 1, now, now, None, scalar
            )
        )
        replacements: list[RelationReplacement] = []
        graph = decision.graph
        if graph is None:
            raise AccessDeniedError
        for field in decision.definition.fields:
            if (
                field.type not in {"relation", "relation_many"}
                or field.key not in values
            ):
                continue
            relation = graph.endpoint(decision.definition.key, field.key)
            reverse = (
                relation.source.key != decision.definition.key
                or relation.spec.source_field != field.key
            )
            endpoint = RelationEndpoint(
                relation, RecordReference(row.object_key, row.id), reverse
            )
            replacement = replacement_from_value(endpoint, values[field.key])
            for target in replacement.targets:
                if decision.actor_id is None:
                    raise AccessDeniedError
                target_decision = await self.authorization.resolve(
                    decision.actor_id, target.object_key, reference=True
                )
                target_decision.require("read")
                await self.reader.get(
                    target.object_key,
                    target.record_id,
                    selection=target_decision.selection("read"),
                    projection=RecordProjection(
                        target_decision.definition.id, frozenset()
                    ),
                )
            replacements.append(replacement)
        preview = await self.calculations.preview(row, tuple(replacements))
        return {
            **values,
            **{key: encode(value) for key, value in preview.values.items()},
        }

    @staticmethod
    async def _inputs(
        requirements: tuple[Requirements, ...],
        definition: ObjectDefinition,
        values: dict[str, object],
        evaluator: ConditionEvaluator,
    ) -> tuple[list[str], list[dict[str, object]]]:
        fields: list[str] = []
        conditions: list[dict[str, object]] = []
        for item in requirements:
            for key in item.required_fields:
                if definition.field(key).type in {"relation", "relation_many"}:
                    raw: dict[str, object] = {"field": key, "op": "is_not_null"}
                    valid = await evaluator.matches(
                        raw, parse_filters([raw], definition)[0]
                    )
                else:
                    valid = not is_empty_value(values.get(key))
                if not valid:
                    fields.append(key)
            checks = [
                (raw, await evaluator.matches(raw, parse_filters([raw], definition)[0]))
                for raw in item.conditions or []
            ]
            conditions.extend(raw for raw, valid in checks if not valid)
        return sorted(set(fields)), conditions

    async def validate_current(self, record: RecordResult, actor: UUID | None) -> None:
        definition = await self.registry.get(self.store.uow.session, record.object_key)
        await self.prepare(definition, {}, record, actor)

    async def saved(
        self,
        definition: ObjectDefinition,
        before: RecordResult | None,
        after: RecordResult,
        actor: UUID | None,
    ) -> None:
        _, config = await self.store.get(definition.key)
        if not config.enabled:
            return
        pipeline = config.selected(after.values.get(config.pipeline_field))
        stage = pipeline.stage(str(after.values.get(config.status_field)))
        old = (
            pipeline.stage(str(before.values.get(config.status_field)))
            if before
            else None
        )
        if old is not None and old.id == stage.id:
            return
        transition = next(
            (
                item
                for item in pipeline.transitions
                if old is not None
                and item.from_stage_id == old.id
                and item.to_stage_id == stage.id
                and item.active
            ),
            None,
        )
        entered = after.values.get(config.entered_at_field)
        if not isinstance(entered, datetime):
            fail_value("Stage entry timestamp was not maintained")
        old_entered = before.values.get(config.entered_at_field) if before else None
        duration = (
            max(0, int((entered - old_entered).total_seconds()))
            if isinstance(old_entered, datetime)
            else 0
        )
        await self.record_transition(
            pipeline.id, old, stage, transition, entered, duration, actor, before, after
        )

    async def record_transition(  # noqa: PLR0913 - persisted stage event and its snapshots
        self,
        pipeline_id: UUID,
        old: Stage | None,
        stage: Stage,
        transition: Transition | None,
        entered: datetime,
        duration: int,
        actor: UUID | None,
        before: RecordResult | None,
        after: RecordResult,
    ) -> None:
        identity = uuid4()
        await self.store.append(
            {
                "id": identity,
                "object_key": after.object_key,
                "record_id": after.id,
                "pipeline_id": pipeline_id,
                "from_stage_id": old.id if old else None,
                "to_stage_id": stage.id,
                "transition_id": transition.id if transition else None,
                "entered_at": entered,
                "duration_seconds": duration,
                "actor_id": actor,
                "source": "create" if before is None else "transition",
            }
        )
        self.changes.action(
            "pipeline.transition",
            after.object_key,
            after.id,
            {
                "pipelineId": str(pipeline_id),
                "fromStageId": str(old.id) if old else None,
                "toStageId": str(stage.id),
                "transitionId": str(transition.id) if transition else None,
                "historyId": str(identity),
                "enteredAt": entered.isoformat(),
                "durationSeconds": duration,
                "pipelineHooks": [
                    *(
                        [
                            {
                                "scope": "stageExit",
                                "scopeId": str(old.id),
                                "workflowIds": [
                                    str(item) for item in old.exit_workflow_ids
                                ],
                            }
                        ]
                        if old and old.exit_workflow_ids
                        else []
                    ),
                    {
                        "scope": "stage",
                        "scopeId": str(stage.id),
                        "workflowIds": [str(item) for item in stage.workflow_ids],
                    },
                    *(
                        [
                            {
                                "scope": "transition",
                                "scopeId": str(transition.id),
                                "workflowIds": [
                                    str(item) for item in transition.workflow_ids
                                ],
                            }
                        ]
                        if transition
                        else []
                    ),
                ],
                "version": after.version,
                "after": record_payload(after),
                "before": record_payload(before) if before else None,
            },
        )


def elapsed(config: PipelineConfiguration, values: dict[str, ScalarValue]) -> int:
    entered = values.get(config.entered_at_field)
    return (
        max(0, int((datetime.now(UTC) - entered).total_seconds()))
        if isinstance(entered, datetime)
        else 0
    )


def _paused_stage(
    patch: dict[str, object],
    current: RecordResult | None,
    config: PipelineConfiguration,
    pipeline: Pipeline,
) -> None:
    retained = current.values[config.status_field] if current else pipeline.start.key
    if config.status_field in patch and patch[config.status_field] != retained:
        fail_value("The pipeline model is paused")
    if current is None:
        patch[config.pipeline_field] = str(pipeline.id)
        patch[config.status_field] = retained


def _require_same_pipeline(
    patch: dict[str, object],
    current: RecordResult | None,
    config: PipelineConfiguration,
    selected: object,
) -> None:
    if (
        current is not None
        and config.pipeline_field in patch
        and patch[config.pipeline_field] != selected
    ):
        fail_value("Pipeline selection cannot change after a record is created")
