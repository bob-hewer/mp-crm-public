"""Enforce newly assigned options at the common transactional record writer."""

from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.options.availability import (
    OptionAvailability,
    selected_keys,
)
from mp_crm.options.errors import OptionUnavailableError
from mp_crm.options.rule_conditions import option_rules
from mp_crm.options.rules import needs_resolver
from mp_crm.options.sources import source_for_field
from mp_crm.records.condition_inputs import ConditionInputs
from mp_crm.records.filter_matcher import ConditionContext
from mp_crm.records.models import ObjectDefinition, RecordResult


class OptionRuntime:
    def __init__(
        self,
        authorization: RecordAuthorization,
        availability: OptionAvailability,
        inputs: ConditionInputs,
    ) -> None:
        self.authorization, self.availability, self.inputs = (
            authorization,
            availability,
            inputs,
        )

    async def capture(
        self,
        actor: UUID | None,
        definition: ObjectDefinition,
        current: RecordResult,
        draft: dict[str, object],
    ) -> ConditionContext | None:
        if actor is None:
            return None
        rules = tuple(
            rule
            for field in definition.fields
            if field.key in draft
            and needs_resolver(field)
            and field.type in {"enum", "multi_enum"}
            and (
                set(selected_keys(field, draft[field.key]))
                - set(selected_keys(field, current.values.get(field.key)))
            )
            for rule in option_rules(field.config.get("optionRules", []), definition)
        )
        if not rules:
            return None
        decision = await self.authorization.resolve(
            actor, current.object_key, reference=True
        )
        return await self.inputs.capture(
            decision,
            current,
            draft,
            tuple(item for rule in rules for item in rule.parsed),
        )

    async def validate(  # noqa: PLR0913 - common writer's candidate and captured inputs
        self,
        definition: ObjectDefinition,
        current: RecordResult | None,
        values: dict[str, object],
        actor: UUID | None,
        *,
        draft: dict[str, object] | None = None,
        context: ConditionContext | None = None,
    ) -> None:
        target = {
            key: value
            for key, value in values.items()
            if needs_resolver(definition.field(key))
            and definition.field(key).type in {"enum", "multi_enum"}
        }
        if not target:
            return
        changed = any(
            set(selected_keys(definition.field(key), value))
            - (
                set(selected_keys(definition.field(key), current.values.get(key)))
                if current
                else set()
            )
            for key, value in target.items()
        )
        if not changed:
            return
        if actor is None:
            self._intrinsic(definition, current, target)
            return
        decision = await self.authorization.resolve(
            actor, definition.key, reference=definition.persistence != "physical"
        )
        await self.availability.validate(
            decision, current, (draft or {}) | values, context=context
        )

    @staticmethod
    def _intrinsic(
        definition: ObjectDefinition,
        current: RecordResult | None,
        values: dict[str, object],
    ) -> None:
        # Trusted bootstrap has no actor yet. Unconditional source membership is
        # actor-independent; contextual policies still require a real principal.
        for key, value in values.items():
            field = definition.field(key)
            added = set(selected_keys(field, value)) - set(
                selected_keys(field, current.values.get(key) if current else None)
            )
            if not added:
                continue
            if (
                field.config.get("optionRules")
                or field.config.get("pipelineRole") == "status"
            ):
                raise AccessDeniedError
            allowed = {
                item.key for item in source_for_field(field).items if item.active
            }
            if rejected := sorted(added - allowed):
                raise OptionUnavailableError(key, rejected)
