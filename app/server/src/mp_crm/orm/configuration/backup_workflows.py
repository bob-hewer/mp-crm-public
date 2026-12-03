"""Project selected workflow data before publishing an archive's configuration."""

from collections.abc import Awaitable, Callable, Mapping
from uuid import UUID

from pydantic import ValidationError
from sqlalchemy import RowMapping, select
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.backup_plan import json_object
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.authored_resources import pipeline_hook_object
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.orm.configuration.backup_records import Row
from mp_crm.orm.workflows.executions import published_definition
from mp_crm.orm.workflows.restore_publication import WorkflowRestorePublication
from mp_crm.orm.workflows.tables import versions, workflows


def _identity(value: object) -> UUID:
    try:
        return UUID(str(value))
    except ValueError as exc:
        msg = "Invalid workflow identifier in backup"
        raise InvalidBackupError(msg) from exc


def _action(payload: bytes) -> Action:
    try:
        return Action.model_validate(json_object(payload).get("definition"))
    except ValidationError as exc:
        msg = "Invalid workflow action in backup"
        raise InvalidBackupError(msg) from exc


async def prepare_workflow_restore(
    session: AsyncSession,
    sections: Mapping[str, bytes],
    rows: Mapping[str, Row],
    write_rows: Callable[[], Awaitable[None]],
) -> WorkflowRestorePublication | None:
    drafts = {
        _identity(key.removeprefix("workflowDraft:")): json_object(payload)["draft"]
        for key, payload in sections.items()
        if key.startswith("workflowDraft:")
    }
    actions = {
        _identity(key.removeprefix("workflowAction:")): _action(payload)
        for key, payload in sections.items()
        if key.startswith("workflowAction:")
    }
    selected = {
        _identity(row["id"]): row
        for key, row in rows.items()
        if key.startswith("mp_workflow/")
    }
    if any(type(row.get("active")) is not bool for row in selected.values()):
        msg = "Invalid workflow activation state in backup"
        raise InvalidBackupError(msg)
    if not (drafts or actions or rows):
        return None

    untouched_pins = await session.execute(
        select(workflows.c.id, workflows.c.published_version_id).where(
            workflows.c.id.in_(drafts.keys() - selected.keys())
        )
    )
    pins = dict(untouched_pins.tuples().all())
    pins.update(
        {
            key: _identity(pin)
            if (pin := row["published_version_id"]) is not None
            else None
            for key, row in selected.items()
        }
    )
    imported_versions = {
        _identity(row["id"]): row
        for key, row in rows.items()
        if key.startswith("mp_workflow_version/")
    }
    stored_versions = await session.execute(
        select(versions).where(
            versions.c.id.in_(set(pins.values()) - {None} | imported_versions.keys())
        )
    )
    effective_versions: dict[UUID, RowMapping | Mapping[str, object]] = {
        row["id"]: row for row in stored_versions.mappings()
    }
    if effective_versions.keys() & imported_versions.keys():
        msg = "Published workflow versions are immutable."
        raise InvalidBackupError(msg)
    effective_versions.update(imported_versions)
    try:
        version_definitions = {
            key: published_definition(row) for key, row in imported_versions.items()
        }
    except ValidationError as exc:
        msg = "Invalid published workflow definition in backup"
        raise InvalidBackupError(msg) from exc

    hooks = {key: pipeline_hook_object(draft) for key, draft in drafts.items()}
    published: dict[UUID, PublishedWorkflow | None] = dict.fromkeys(selected)
    for key, pin in pins.items():
        if pin is None:
            continue
        row = effective_versions.get(pin)
        if row is None or _identity(row["workflow_id"]) != key:
            msg = "Backup workflow version is missing or belongs to another workflow"
            raise InvalidBackupError(msg)
        definition = version_definitions.get(pin) or published_definition(row)
        trigger = definition.trigger
        hooks[key] = (
            trigger.object_key if trigger.kind == "pipeline_transition" else None
        )
        if key in selected:
            published[key] = PublishedWorkflow(
                pin, key, definition, active=selected[key].get("active") is True
            )

    return WorkflowRestorePublication(hooks, published, actions, write_rows)
