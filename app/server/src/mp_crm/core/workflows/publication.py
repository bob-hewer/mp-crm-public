"""Resolve selected resources and validate trigger settings before publication."""

from uuid import UUID

from pydantic import ValidationError

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import blocked_at
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.authority import bind_publication_actor, publisher_pin
from mp_crm.core.workflows.call_contracts import (
    call_nodes,
    input_fields,
    target_id,
    validate_call_signature,
)
from mp_crm.core.workflows.definition import Definition, Trigger
from mp_crm.core.workflows.event_settings import EventSettings
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.i_repository import IWorkflowRepository
from mp_crm.core.workflows.timer_planner import WorkflowTimerPlanner
from mp_crm.core.workflows.validation_errors import (
    WorkflowValidationError,
    settings_errors,
)
from mp_crm.core.workflows.value_validation import WorkflowValueValidation
from mp_crm.core.workflows.webhooks import WebhookSettings
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import readable_field
from mp_crm.records.filters import parse_filters

RECORD_KINDS = {
    "create",
    "read",
    "update",
    "delete",
    "restore",
    "purge",
    "relate",
    "unrelate",
    "pipeline_transition",
}


def record_trigger_settings(
    trigger: Trigger, decision: RecordDecision
) -> EventSettings:
    settings = EventSettings.model_validate(trigger.config.get("event", {}))
    decision.validate_query(parse_filters(settings.filters, decision.definition), None)
    for key in settings.fields:
        if readable_field(
            decision.definition, key
        ).archived or not decision.field_readable(key):
            fail_value(f"Tracked field '{key}' must be readable and active")
    if settings.fields and trigger.kind not in {"create", "update"}:
        fail_value("Tracked fields apply only to create/update")
    if settings.filters and trigger.kind in {"relate", "unrelate"}:
        fail_value("Relation triggers use relation and target selection")
    if settings.relation_key:
        if trigger.kind not in {"relate", "unrelate"} or decision.graph is None:
            fail_value("Relation selection requires a relation trigger")
        relation = decision.graph.get(decision.definition.key, settings.relation_key)
        settings = settings.model_copy(update={"relation_id": relation.id})
    return settings


class WorkflowPublication:
    def __init__(
        self,
        repository: IWorkflowRepository,
        accounts: IAccountRepository,
        authorization: RecordAuthorization,
        timers: WorkflowTimerPlanner,
        values: WorkflowValueValidation,
    ) -> None:
        self._repository = repository
        self._accounts = accounts
        self._authorization = authorization
        self._timers = timers
        self._values = values

    async def resolve(self, actor_id: UUID, draft: object) -> Definition:
        try:
            definition = Definition.model_validate(draft)
            trigger = definition.trigger
            if trigger.kind == "subworkflow":
                input_fields(trigger)
            if type(trigger.config.get("enabled", True)) is not bool:
                fail_value("Trigger enabled must be boolean")
            if trigger.kind == "action":
                trigger = await self._action(trigger)
            elif trigger.kind in RECORD_KINDS:
                trigger = await self._record(actor_id, trigger)
            executor = await self._executor(actor_id, trigger)
            trigger = bind_publication_actor(trigger, actor_id)
            resolved = definition.model_copy(update={"trigger": trigger})
            await self._validate_calls(resolved)
            await self._values.validate(executor, resolved)
        except ValidationError as error:
            raise WorkflowValidationError(settings_errors(error)) from None
        except ValueError as error:
            raise WorkflowValidationError((str(error),)) from None
        else:
            return resolved

    async def _validate_calls(self, definition: Definition) -> None:
        for node in call_nodes(definition.graph):
            target = await self._repository.published(target_id(node.config))
            if not target.enabled:
                fail_value("Called workflow is inactive")
            validate_call_signature(node, definition.trigger, target.definition.trigger)

    async def _executor(self, actor_id: UUID, trigger: Trigger) -> UUID:
        if trigger.kind == "webhook":
            webhook = WebhookSettings.model_validate(trigger.config.get("webhook"))
            if webhook.actor_id != actor_id:
                fail_value("Webhook principal must be the authenticated publisher")
            await self._active_webhook(webhook.actor_id)
        elif trigger.kind in {"schedule", "field_date"}:
            await self._timers.validate(trigger, publisher_id=actor_id)
        return actor_id

    async def _active_webhook(self, actor_id: UUID) -> None:
        account = await self._accounts.get(actor_id)
        if (
            account is None
            or account.deleted_at is not None
            or blocked_at(account) is not None
        ):
            fail_value("Webhook requires an active execution account")

    async def _action(self, trigger: Trigger) -> Trigger:
        action_id = trigger.config.get("actionId")
        if action_id is not None:
            record = await self._repository.get_action(UUID(str(action_id)))
            action = Action.model_validate(record["definition"])
            return trigger.model_copy(
                update={
                    "object_key": action.object_key,
                    "config": {
                        **trigger.config,
                        "action": json_object(action.model_dump_json()),
                    },
                }
            )
        if "action" in trigger.config:
            action = Action.model_validate(trigger.config["action"])
            if action.object_key != trigger.object_key:
                fail_value("Action object must match the trigger object")
        return trigger

    async def _record(self, actor_id: UUID, trigger: Trigger) -> Trigger:
        if not trigger.object_key:
            fail_value("Record trigger requires an object")
        decision = await self._authorization.resolve(actor_id, trigger.object_key)
        settings = record_trigger_settings(trigger, decision)
        return trigger.model_copy(
            update={
                "config": {
                    **trigger.config,
                    "event": json_object(settings.model_dump_json()),
                }
            }
        )

    async def install(self, version: PublishedWorkflow) -> None:
        await self._timers.install(version)

    async def validate_activation(
        self, actor_id: UUID, version: PublishedWorkflow
    ) -> None:
        """Recheck the published contract without changing its execution identity."""
        trigger = version.definition.trigger
        executor = publisher_pin(trigger) or actor_id
        try:
            if trigger.kind == "webhook":
                webhook = WebhookSettings.model_validate(trigger.config.get("webhook"))
                executor = webhook.actor_id
                await self._active_webhook(executor)
            elif trigger.kind in {"schedule", "field_date"}:
                settings = await self._timers.validate(
                    trigger, publisher_id=publisher_pin(trigger)
                )
                if settings is not None:
                    executor = settings.actor_id
            elif trigger.kind == "action":
                trigger = await self._action(trigger)
            elif trigger.kind in RECORD_KINDS:
                await self._record(executor, trigger)
            definition = version.definition.model_copy(update={"trigger": trigger})
            await self._validate_calls(definition)
            await self._values.validate(
                executor,
                definition,
                published=True,
            )
        except ValidationError as error:
            raise WorkflowValidationError(settings_errors(error)) from None
        except ValueError as error:
            raise WorkflowValidationError((str(error),)) from None
