"""Portable authoring documents exclude execution authority and published snapshots."""

from uuid import UUID

from pydantic import ValidationError

from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.workflows.actions import Action

MAX_NAME_LENGTH = 120
type WorkflowDocuments = list[dict[str, object]]


def pipeline_hook_object(draft: object) -> str | None:
    if (
        is_string_object(draft)
        and is_string_object(trigger := draft.get("trigger"))
        and trigger.get("kind") == "pipeline_transition"
        and isinstance(owner := trigger.get("object_key"), str)
    ):
        return owner
    return None


def parse_workflow_resources(raw: object, *, actions: bool) -> WorkflowDocuments:
    if not is_object_array(raw):
        msg = "Workflow resources must be an array"
        raise ConfigurationInvalidError(msg)
    items: dict[str, dict[str, object]] = {}
    keys = {"id", "definition"} if actions else {"id", "name", "draft"}
    for row in raw:
        if not is_string_object(row) or set(row) != keys:
            msg = "Workflow authoring document contains missing or unknown properties"
            raise ConfigurationInvalidError(msg)
        identity = row.get("id")
        try:
            normalized = str(UUID(str(identity)))
        except ValueError as exc:
            msg = "Workflow resource ID must be a UUID"
            raise ConfigurationInvalidError(msg) from exc
        if not isinstance(identity, str) or normalized != identity or identity in items:
            msg = "Workflow resources need unique canonical UUIDs"
            raise ConfigurationInvalidError(msg)
        item: dict[str, object]
        if actions:
            try:
                definition = Action.model_validate(row["definition"])
            except ValidationError as exc:
                msg = f"Invalid action definition for {identity}"
                raise ConfigurationInvalidError(msg) from exc
            item = {
                "id": identity,
                "definition": definition.model_dump(mode="json", by_alias=True),
            }
        else:
            name, draft = row["name"], row["draft"]
            if (
                not isinstance(name, str)
                or not 1 <= len(name.strip()) <= MAX_NAME_LENGTH
                or not is_string_object(draft)
            ):
                msg = f"Invalid workflow name or draft for {identity}"
                raise ConfigurationInvalidError(msg)
            item = {"id": identity, "name": name, "draft": draft}
        items[identity] = item
    return [items[key] for key in sorted(items)]
