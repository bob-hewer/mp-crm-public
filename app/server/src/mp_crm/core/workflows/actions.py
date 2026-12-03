"""Semantic action scopes, shared by every presentation of a record/object."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING, Literal, Self
from uuid import UUID

from pydantic import Field, TypeAdapter, model_validator

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.workflows.definition import WorkflowModel
from mp_crm.core.workflows.errors import invalid
from mp_crm.core.workflows.form_templates import first_inline, preview_form

if TYPE_CHECKING:
    from collections.abc import Mapping

    from mp_crm.core.workflows.execution_models import PublishedWorkflow


ActionScope = Literal["object", "record", "selection"]
_MAX_LEGACY_PLACEMENTS = 32
_LEGACY_SCOPES: dict[str, ActionScope] = {
    "entity": "object",
    "record": "record",
    "selection": "selection",
}
_SURFACE_SCOPES: dict[str, ActionScope] = {
    "list": "object",
    "kanban": "object",
    "calendar": "object",
    "record": "record",
    "compact": "record",
    "modal": "record",
    "bulk": "selection",
}


def action_scope(surface: str) -> str:
    """Old entry points resolve to the same catalogue as their semantic scope."""
    return _SURFACE_SCOPES.get(surface, surface)


class Placement(WorkflowModel):
    """Read-only upgrade input; new definitions never persist placements."""

    surface: str = Field(pattern=r"^[a-z][a-z0-9_.-]{0,63}$")
    position: int = Field(default=10, ge=-100, le=100, strict=True)


_PLACEMENTS = TypeAdapter(tuple[Placement, ...])
_TARGET: TypeAdapter[Literal["entity", "record", "selection"]] = TypeAdapter(
    Literal["entity", "record", "selection"]
)


class Action(WorkflowModel):
    key: str = Field(pattern=r"^[a-z][a-z0-9_-]{0,63}$")
    label: str = Field(min_length=1, max_length=120)
    object_key: str = Field(pattern=r"^[A-Z][A-Za-z0-9]{0,62}$")
    mode: Literal["button", "api", "button_api"] = "button_api"
    scope: ActionScope = "record"
    position: int = Field(default=10, ge=-100, le=100, strict=True)
    icon: str = Field(default="bolt", max_length=120)
    icon_only: bool = Field(default=False, strict=True)
    color: str = Field(default="primary", max_length=64)
    variant: Literal["solid", "outline", "soft", "ghost", "link"] = "outline"

    @model_validator(mode="before")
    @classmethod
    def upgrade_placements(cls, value: object) -> object:
        if not is_string_object(value):
            return value
        result = dict(value)
        # Grouping is shared responsive UI behavior, not action configuration.
        result.pop("grouped", None)
        has_legacy_target = "target" in result
        target = result.pop("target", None)
        placements = _PLACEMENTS.validate_python(result.pop("placements", ()))
        if len(placements) > _MAX_LEGACY_PLACEMENTS:
            invalid("Action has too many legacy placements")
        if len({item.surface for item in placements}) != len(placements):
            invalid("Action placements must have unique surfaces")
        if has_legacy_target:
            legacy_scope = _LEGACY_SCOPES[_TARGET.validate_python(target)]
            if "scope" in result and result["scope"] != legacy_scope:
                invalid("Action scope and legacy target disagree")
            result.setdefault("scope", legacy_scope)
        scope = result.get("scope", "record")
        # Prefer the first placement in the target's scope, then the first
        # legacy placement. Target remains authoritative during upgrade.
        position = next(
            (
                item.position
                for item in placements
                if action_scope(item.surface) == scope
            ),
            placements[0].position if placements else 10,
        )
        result.setdefault("position", position)
        return result

    @model_validator(mode="after")
    def nonblank_label(self) -> Self:
        if not self.label.strip():
            invalid("Action label must not be blank")
        return self

    def visible_at(self, surface: str) -> bool:
        return self.mode != "api" and action_scope(surface) == self.scope


def configured_action(
    version: PublishedWorkflow, catalogue: Mapping[UUID, Action]
) -> PublishedWorkflow:
    """Current action settings wrap an unchanged published execution graph."""
    trigger = version.definition.trigger
    if trigger.kind != "action":
        return version
    reference = trigger.config.get("actionId")
    action = catalogue.get(
        UUID(str(reference)) if reference is not None else version.workflow_id
    )
    if action is None:
        if reference is not None:
            invalid("Published workflow action is unavailable")
        return version
    return replace(
        version,
        definition=version.definition.model_copy(
            update={
                "trigger": trigger.model_copy(
                    update={
                        "object_key": action.object_key,
                        "config": {
                            **trigger.config,
                            "action": json_object(action.model_dump_json()),
                        },
                    }
                )
            }
        ),
    )


def published_action_payloads(
    version: PublishedWorkflow,
) -> tuple[tuple[str, dict[str, object]], ...]:
    trigger = version.definition.trigger
    if (
        trigger.kind != "action"
        or not version.enabled
        or "action" not in trigger.config
    ):
        return ()
    action = Action.model_validate(trigger.config["action"])
    if action.mode == "api":
        return ()

    form = first_inline(version.definition.graph)
    return (
        (
            action.scope,
            {
                **action.model_dump(mode="json"),
                "workflowId": str(version.workflow_id),
                "versionId": str(version.id),
                # Existing wire target supports the compatible backend-first rollout.
                "target": "entity" if action.scope == "object" else action.scope,
                "iconOnly": action.icon_only,
                **({"inlineForm": preview_form(form)} if form else {}),
            },
        ),
    )


def ordered_actions(actions: tuple[Action, ...], surface: str) -> tuple[Action, ...]:
    return tuple(
        sorted(
            (action for action in actions if action.visible_at(surface)),
            key=lambda action: (action.position, action.key),
        )
    )
