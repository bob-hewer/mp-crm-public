"""Change-side workflow preparation; consumers never load or repair snapshots."""

from __future__ import annotations

import hashlib
import json
from copy import deepcopy
from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import select

from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.workflows.actions import (
    Action,
    action_scope,
    configured_action,
    published_action_payloads,
)
from mp_crm.core.workflows.definition import Definition
from mp_crm.core.workflows.event_settings import EventSettings
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.timer_models import FieldDateSettings
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.workflows.tables import actions, versions, workflows
from mp_crm.records.errors import fail_value

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, AsyncSession


@dataclass(frozen=True, slots=True)
class PreparedWorkflowVersion:
    id: UUID
    workflow_id: UUID
    checksum: str
    source: str
    active: bool | None = None
    activation_generation: int = 0


@dataclass(frozen=True, slots=True)
class PreparedWorkflowAction:
    id: UUID
    revision: int
    source: str


@dataclass(frozen=True, slots=True)
class PreparedWorkflows:
    """Transportable immutable candidate, identified by exact version contents."""

    versions: tuple[PreparedWorkflowVersion, ...]
    actions: tuple[PreparedWorkflowAction, ...] = ()

    @property
    def revision(self) -> str:
        return hashlib.sha256(
            json.dumps(
                {
                    "versions": [
                        [
                            str(item.workflow_id),
                            str(item.id),
                            item.checksum,
                            item.source,
                            item.active,
                            item.activation_generation,
                        ]
                        for item in self.versions
                    ],
                    "actions": [
                        [str(item.id), item.revision, item.source]
                        for item in self.actions
                    ],
                }
            ).encode()
        ).hexdigest()


class PreparedWorkflowCatalogue:
    """One atomic ready snapshot; publication ordering belongs to the coordinator.

    Prepare may inspect a writer's uncommitted candidate. Install must only run
    after commit and while the shared publication gate excludes stale readers.
    Warm is for startup/recovery, never a request fallback.
    """

    def __init__(self) -> None:
        self._ready: _Ready | None = None

    @property
    def ready_revision(self) -> str | None:
        return None if self._ready is None else self._ready.revision

    def export(
        self,
    ) -> tuple[
        str,
        tuple[PublishedWorkflow, ...],
        dict[tuple[str | None, str], tuple[dict[str, object], ...]],
    ]:
        ready = self._ready
        if ready is None:
            raise ConfigurationUnavailableError
        return (
            ready.revision,
            tuple(item for items in ready.by_object.values() for item in items),
            ready.actions,
        )

    def restore(
        self,
        revision: str,
        items: tuple[PublishedWorkflow, ...],
        actions: dict[tuple[str | None, str], tuple[dict[str, object], ...]],
    ) -> None:
        """Install a structurally checked prepared wire snapshot without compiling."""
        by_object: dict[str | None, list[PublishedWorkflow]] = {}
        for item in items:
            by_object.setdefault(item.definition.trigger.object_key, []).append(item)
        self._ready = _Ready(
            revision, {key: tuple(value) for key, value in by_object.items()}, actions
        )

    @staticmethod
    async def prepare(
        connection: AsyncConnection | AsyncSession,
    ) -> PreparedWorkflows:
        """Caller owns the publication fence and transaction lifecycle."""
        rows = (
            await connection.execute(
                select(versions, workflows.c.active, workflows.c.activation_generation)
                .join(workflows, workflows.c.published_version_id == versions.c.id)
                .order_by(workflows.c.id)
            )
        ).mappings()
        action_rows = (
            await connection.execute(select(actions).order_by(actions.c.id))
        ).mappings()
        return PreparedWorkflows(
            tuple(
                PreparedWorkflowVersion(
                    row["id"],
                    row["workflow_id"],
                    str(row["checksum"]),
                    str(row["definition_json"]),
                    bool(row["active"]),
                    int(row["activation_generation"]),
                )
                for row in rows
            ),
            tuple(
                PreparedWorkflowAction(
                    row["id"], int(row["revision"]), str(row["definition_json"])
                )
                for row in action_rows
            ),
        )

    def install(self, candidate: PreparedWorkflows) -> None:
        """Validate the whole replacement before making any of it visible."""
        prepared: list[PublishedWorkflow] = []
        catalogue = {
            item.id: Action.model_validate_json(item.source)
            for item in candidate.actions
        }
        seen: set[UUID] = set()
        for item in candidate.versions:
            definition = Definition.model_validate_json(item.source)
            if definition.checksum() != item.checksum or item.workflow_id in seen:
                fail_value("Invalid prepared workflow publication")
            seen.add(item.workflow_id)
            trigger = definition.trigger
            settings = None
            enabled = (
                item.active
                if item.active is not None
                else trigger.config.get("enabled") is not False
            )
            if enabled:
                if trigger.kind == "field_date":
                    settings = FieldDateSettings.model_validate(
                        trigger.config.get("timer")
                    )
                elif trigger.kind in {
                    "create",
                    "read",
                    "update",
                    "delete",
                    "relate",
                    "unrelate",
                }:
                    settings = EventSettings.model_validate(
                        trigger.config.get("event", {})
                    )
            prepared.append(
                configured_action(
                    PublishedWorkflow(
                        item.id,
                        item.workflow_id,
                        definition,
                        settings,
                        item.active,
                        item.activation_generation,
                    ),
                    catalogue,
                )
            )
        by_object: dict[str | None, list[PublishedWorkflow]] = {}
        actions: dict[tuple[str | None, str], list[dict[str, object]]] = {}
        for item in sorted(prepared, key=lambda item: item.workflow_id):
            by_object.setdefault(item.definition.trigger.object_key, []).append(item)
            for surface, payload in published_action_payloads(item):
                actions.setdefault(
                    (item.definition.trigger.object_key, surface), []
                ).append(payload)
        self._ready = _Ready(
            candidate.revision,
            {key: tuple(items) for key, items in by_object.items()},
            {key: tuple(items) for key, items in actions.items()},
        )

    async def warm(self, engine: AsyncEngine) -> PreparedWorkflows:
        async with engine.begin() as connection:
            await lock_calculations(connection, shared=True)
            candidate = await self.prepare(connection)
            self.install(candidate)
        return candidate

    def matching(
        self,
        object_key: str,
        kinds: tuple[str, ...],
    ) -> tuple[PublishedWorkflow, ...]:
        ready = self._ready
        if ready is None:
            raise ConfigurationUnavailableError
        return tuple(
            PublishedWorkflow(
                item.id,
                item.workflow_id,
                item.definition.model_copy(deep=True),
                item.prepared_settings.model_copy(deep=True)
                if item.prepared_settings is not None
                else None,
                item.active,
                item.activation_generation,
            )
            for item in ready.by_object.get(object_key, ())
            if item.definition.trigger.kind in kinds
        )

    def actions(self, object_key: str, surface: str) -> tuple[dict[str, object], ...]:
        ready = self._ready
        if ready is None:
            raise ConfigurationUnavailableError
        return deepcopy(ready.actions.get((object_key, action_scope(surface)), ()))


@dataclass(frozen=True, slots=True)
class _Ready:
    revision: str
    by_object: dict[str | None, tuple[PublishedWorkflow, ...]]
    actions: dict[tuple[str | None, str], tuple[dict[str, object], ...]]
