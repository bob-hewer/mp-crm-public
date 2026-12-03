"""One authorized resolver for editors, pipeline stages, and record assignment."""

from dataclasses import dataclass, replace
from typing import Literal, cast

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.dynamic_value_scope import condition_scopes
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.options.errors import OptionUnavailableError
from mp_crm.options.rule_conditions import OptionRule, option_rules
from mp_crm.options.rules import needs_resolver
from mp_crm.options.sources import OptionItem, OptionSourceSnapshot, source_for_field
from mp_crm.pipelines.options import PipelineOptions
from mp_crm.records.condition_evaluator import ConditionEvaluator
from mp_crm.records.condition_inputs import ConditionInputs, record_candidate
from mp_crm.records.field_catalogue import readable_field
from mp_crm.records.filter_matcher import ConditionContext
from mp_crm.records.filters import DynamicFilter, iter_filters
from mp_crm.records.models import FieldDefinition, RecordResult
from mp_crm.records.reader import RecordReader

type OptionPurpose = Literal["select", "suggest", "filter"]


@dataclass(frozen=True, slots=True)
class AvailableOptions:
    source: OptionSourceSnapshot
    allowed: frozenset[str]
    selected: tuple[str, ...]
    dependencies: dict[str, list[str]]

    def payload(self) -> dict[str, object]:
        by_key = {item.key: item for item in self.source.items}
        return {
            "sourceRevision": self.source.revision,
            "items": [
                self.item(item)
                for item in self.source.items
                if item.key in self.allowed
            ],
            "selected": [
                self.item(by_key[key])
                if key in by_key
                else {
                    "key": key,
                    "label": key,
                    "order": 0,
                    "active": False,
                    "selectable": False,
                    "color": None,
                    "icon": None,
                    "description": None,
                    "itemId": None,
                    "catalogId": None,
                }
                for key in self.selected
            ],
            "dependencies": self.dependencies,
        }

    def item(self, item: OptionItem) -> dict[str, object]:
        return {
            "key": item.key,
            "label": item.label,
            "order": item.order,
            "active": item.active,
            "selectable": item.key in self.allowed,
            "color": item.color,
            "icon": item.icon,
            "description": item.description,
            "itemId": str(item.id) if item.id is not None else None,
            "catalogId": self.source.identity
            if self.source.kind == "catalog"
            else None,
        }


def selected_keys(field: FieldDefinition, raw: object) -> tuple[str, ...]:
    if field.type in {"multi_enum", "string_array"}:
        return (
            tuple(str(key) for key in cast("list[object] | tuple[object, ...]", raw))
            if isinstance(raw, (list, tuple))
            else ()
        )
    return (raw,) if isinstance(raw, str) and raw else ()


def dependencies(
    rules: tuple[OptionRule, ...], decision: RecordDecision
) -> dict[str, list[str]]:
    result: dict[str, set[str]] = {
        "current": set(),
        "persisted": set(),
        "related": set(),
    }
    for rule in rules:
        for item in iter_filters(rule.parsed):
            result[rule.input].add(item.field)
            if readable_field(decision.definition, item.field).type in {
                "relation",
                "relation_many",
            }:
                scope = relation_filter_scope(decision, item.field)
                definitions = (
                    (scope.relation.source,)
                    if scope.reverse
                    else scope.relation.targets
                )
                readable = {identity for identity, _ in scope.targets}
                result["related"].update(
                    target.key for target in definitions if target.id in readable
                )
            if isinstance(item, DynamicFilter):
                for operand_scope in condition_scopes(decision, item):
                    path = operand_scope.path
                    result[rule.input].add(path.split(".")[0])
                    if "." in path:
                        result["related"].add(operand_scope.definition.key)
    return {key: sorted(values) for key, values in result.items()}


class OptionAvailability:
    def __init__(
        self, reader: RecordReader, inputs: ConditionInputs, pipelines: PipelineOptions
    ) -> None:
        self.reader, self.inputs, self.pipelines = reader, inputs, pipelines

    async def resolve(  # noqa: PLR0913 - canonical field, record and draft policy input
        self,
        decision: RecordDecision,
        field: FieldDefinition,
        current: RecordResult | None,
        draft: dict[str, object],
        purpose: OptionPurpose = "select",
        *,
        context: ConditionContext | None = None,
    ) -> AvailableOptions:
        if not decision.field_readable(field.key):
            raise AccessDeniedError
        source = source_for_field(field)
        candidate = record_candidate(decision.definition, current, draft)
        selected = selected_keys(field, candidate.get(field.key))
        if field.type not in {"enum", "multi_enum"}:
            labels = {item.label: item.key for item in source.items}
            selected = tuple(labels.get(value, value) for value in selected)
        if purpose == "filter":
            return AvailableOptions(
                source,
                frozenset(item.key for item in source.items),
                selected,
                {"current": [], "persisted": [], "related": []},
            )
        rules = option_rules(field.config.get("optionRules", []), decision.definition)
        parsed = tuple(item for rule in rules for item in rule.parsed)
        context = context or await self.inputs.capture(decision, current, draft, parsed)
        allowed = frozenset(item.key for item in source.items if item.active)
        for rule in rules:
            scoped = replace(context, input=rule.input)
            evaluator = ConditionEvaluator(self.reader, decision, candidate, scoped)
            if all(
                [
                    await evaluator.matches(raw, item)
                    for raw, item in zip(rule.conditions, rule.parsed, strict=True)
                ]
            ):
                allowed &= rule.option_keys
                break
        pipeline_keys = await self.pipelines.allowed(decision, field, current, draft)
        if pipeline_keys is not None:
            allowed &= pipeline_keys
        deps = dependencies(rules, decision)
        if pipeline_keys is not None:
            _, config = await self.pipelines.store.get(decision.definition.key)
            fields = {config.pipeline_field, config.status_field}
            owner = decision.definition.owner_field
            if (
                owner
                and decision.field_readable(owner)
                and any(
                    p.wip_limit_per_performer
                    or any(
                        stage.wip_limit_per_performer or stage.counts_toward_wip
                        for stage in p.stages
                    )
                    for p in config.pipelines
                )
            ):
                fields.add(owner)
            deps["current"] = sorted(set(deps["current"]) | fields)
        return AvailableOptions(source, allowed, selected, deps)

    async def validate(
        self,
        decision: RecordDecision,
        current: RecordResult | None,
        draft: dict[str, object],
        *,
        context: ConditionContext | None = None,
    ) -> None:
        for field in decision.definition.fields:
            if (
                field.key not in draft
                or field.type not in {"enum", "multi_enum"}
                or not needs_resolver(field)
            ):
                continue
            selected = set(selected_keys(field, draft[field.key]))
            previous: set[str] = (
                set(selected_keys(field, current.values.get(field.key)))
                if current
                else set()
            )
            added = selected - previous
            # A full form echo may retain unavailable historical values unchanged.
            if not added:
                continue
            result = await self.resolve(
                decision, field, current, draft, context=context
            )
            rejected = sorted(added - result.allowed)
            if rejected:
                raise OptionUnavailableError(field.key, rejected)
