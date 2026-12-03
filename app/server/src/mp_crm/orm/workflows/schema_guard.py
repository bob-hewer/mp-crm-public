"""Validate live publication/run/effect pins against the schema candidate."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import TYPE_CHECKING
from typing import cast as type_cast

from sqlalchemy import Text, cast, inspect, or_, select
from sqlalchemy.dialects.postgresql import JSONB

from mp_crm.core.workflows.actions import Action, configured_action
from mp_crm.core.workflows.call_contracts import (
    call_nodes,
    target_id,
    validate_call_signature,
)
from mp_crm.core.workflows.definition import Definition
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.metadata_validation import validate_workflow_metadata
from mp_crm.core.workflows.value_validation import operation_objects
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.workflows.executions import published_definition
from mp_crm.orm.workflows.restore_publication import (
    WorkflowRestorePublication,
    workflow_restore_publication,
)
from mp_crm.orm.workflows.tables import actions, runs, versions, workflows
from mp_crm.records.errors import ValueValidationError, fail_definition, fail_value
from mp_crm.records.schema_plan import source_digest
from mp_crm.records.tag_membership import workflow_tag_contract

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.records.models import ObjectDefinition


def _workflow_source(item: ObjectDefinition) -> ObjectDefinition:
    # Task availability changes the CRM navigation, not workflow record contracts.
    source = json.loads(item.snapshot)
    ui = source.get("ui")
    if isinstance(ui, dict) and "tasksEnabled" in ui:
        del ui["tasksEnabled"]
        if not ui:
            del source["ui"]
        return replace(item, snapshot=json.dumps(source))
    return item


async def _validate_restored_calls(
    connection: AsyncConnection,
    definition: Definition,
    selected: Mapping[UUID, PublishedWorkflow | None],
    catalogue: Mapping[UUID, Action],
    *,
    imported: bool,
) -> None:
    for node in call_nodes(definition.graph):
        identity = target_id(node.config)
        if not imported and identity not in selected:
            continue
        if identity in selected:
            target = selected[identity]
        else:
            row = (
                (
                    await connection.execute(
                        select(versions, workflows.c.active)
                        .join(
                            workflows, workflows.c.published_version_id == versions.c.id
                        )
                        .where(
                            workflows.c.id == identity,
                            versions.c.workflow_id == identity,
                        )
                    )
                )
                .mappings()
                .one_or_none()
            )
            target = (
                PublishedWorkflow(
                    row["id"], identity, published_definition(row), active=row["active"]
                )
                if row is not None
                else None
            )
        if target is None or not target.enabled:
            fail_value("Called workflow must be published and active")
        resolved = configured_action(target, catalogue)
        validate_call_signature(node, definition.trigger, resolved.definition.trigger)


async def _validate_imported_workflows(
    connection: AsyncConnection,
    restore: WorkflowRestorePublication,
    catalogue: dict[UUID, Action],
    candidates: Sequence[ObjectDefinition],
) -> None:
    catalogue.update(restore.actions)
    keys = {item.key for item in candidates}
    for action in restore.actions.values():
        if action.object_key not in keys:
            fail_value("Workflow action references a missing object")
    for version in restore.published_versions.values():
        if version is not None and version.active:
            resolved = configured_action(version, catalogue)
            validate_workflow_metadata(resolved.definition, candidates)
            await _validate_restored_calls(
                connection,
                resolved.definition,
                restore.published_versions,
                catalogue,
                imported=True,
            )


async def validate_workflow_candidates(
    connection: AsyncConnection,
    existing: Sequence[ObjectDefinition],
    candidates: Sequence[ObjectDefinition],
) -> None:
    names = await connection.run_sync(lambda sync: set(inspect(sync).get_table_names()))
    required = {workflows.name, versions.name, runs.name, actions.name}
    if not names & required:
        return
    if not required <= names or jobs.name not in names:
        fail_definition("Partial workflow storage requires an owner migration")
    existing_keys = {item.key for item in existing}
    retained = tuple(item for item in candidates if item.key in existing_keys)
    # Compare logical contracts and bound catalog revisions, not generated UUIDs.
    # New objects without an inverse on an old object cannot change an old graph's
    # metadata contract. Legacy drift still fails independently at execution.
    unchanged_existing = len(retained) == len(existing) and source_digest(
        [_workflow_source(item) for item in retained]
    ) == source_digest([_workflow_source(item) for item in existing])
    payload = cast(jobs.c.payload_json, JSONB)
    active_jobs = select(jobs.c.id).where(jobs.c.status.in_(("queued", "running")))
    run_effects = select(payload["runId"].astext).where(
        jobs.c.id.in_(active_jobs),
        jobs.c.handler.in_(("workflow.step", "workflow.http")),
    )
    version_effects = select(payload["versionId"].astext).where(
        jobs.c.id.in_(active_jobs),
        jobs.c.handler == "workflow.event",
    )
    pinned_runs = select(runs.c.version_id).where(
        runs.c.history_purged_at.is_(None),
        or_(
            runs.c.status.in_(("running", "waiting")),
            cast(runs.c.id, Text).in_(run_effects),
        ),
    )
    pinned = or_(
        versions.c.id.in_(pinned_runs), cast(versions.c.id, Text).in_(version_effects)
    )
    current = select(workflows.c.published_version_id).where(
        workflows.c.published_version_id.is_not(None), workflows.c.active
    )
    sources = (
        await connection.execute(
            select(versions, pinned.label("pinned"))
            .where(or_(versions.c.id.in_(current), pinned))
            .order_by(versions.c.id)
        )
    ).mappings()
    catalogue = {
        row.id: Action.model_validate_json(row.definition_json)
        for row in (await connection.execute(select(actions))).all()
    }
    restore = workflow_restore_publication.get()
    if restore is not None:
        await _validate_imported_workflows(connection, restore, catalogue, candidates)
    for row in sources:
        if (
            restore is not None
            and row["workflow_id"] in restore.published_versions
            and not row["pinned"]
        ):
            continue
        definition = Definition.model_validate_json(str(row["definition_json"]))
        resolved = configured_action(
            PublishedWorkflow(row["id"], row["workflow_id"], definition), catalogue
        )
        if restore is not None and restore.published_versions:
            await _validate_restored_calls(
                connection,
                resolved.definition,
                restore.published_versions,
                catalogue,
                imported=False,
            )
        # Resolve action references on every publication. Field validation
        # depends on the logical record contracts consumed by the workflow.
        if not unchanged_existing:
            validate_changed_workflow(resolved.definition, existing, candidates)


def validate_changed_workflow(
    definition: Definition,
    existing: Sequence[ObjectDefinition],
    candidates: Sequence[ObjectDefinition],
) -> None:
    try:
        validate_workflow_metadata(definition, candidates)
    except ValueValidationError as error:
        keys = operation_objects(definition)
        if keys is None or source_digest(
            [workflow_tag_contract(item) for item in existing if item.key in keys]
        ) != source_digest(
            [
                workflow_tag_contract(item)
                for item in _without_added_inverse_endpoints(existing, candidates)
                if item.key in keys
            ]
        ):
            raise
        # An unrelated schema change must not be blocked by existing drift.
        # Recheck the applied schema to keep new diagnostics and changes to
        # any explicitly referenced object subject to the normal guard.
        try:
            validate_workflow_metadata(definition, existing)
        except ValueValidationError as previous:
            if type(previous) is type(error) and previous.args == error.args:
                return
        raise


def _optional_inverse_additions(
    previous: dict[str, ObjectDefinition], current: dict[str, ObjectDefinition]
) -> tuple[dict[tuple[str, str], set[str]], dict[str, set[str]]]:
    additions: dict[tuple[str, str], set[str]] = {}
    fields: dict[str, set[str]] = {}
    for source in current.values():
        old = previous.get(source.key)
        old_relations = {item.key: item for item in old.relations} if old else {}
        for relation in source.relations:
            before = old_relations.get(relation.key)
            known: set[str] = (
                {item.object_key for item in before.target_endpoints}
                if before
                else set()
            )
            for endpoint in relation.target_endpoints:
                target = previous.get(endpoint.object_key)
                if (
                    endpoint.object_key in known
                    or target is None
                    or any(field.key == endpoint.field for field in target.fields)
                    or current[endpoint.object_key].field(endpoint.field).required
                ):
                    continue
                additions.setdefault((source.key, relation.key), set()).add(
                    endpoint.object_key
                )
                fields.setdefault(endpoint.object_key, set()).add(endpoint.field)
    return additions, fields


def _without_added_inverse_endpoints(
    existing: Sequence[ObjectDefinition], candidates: Sequence[ObjectDefinition]
) -> tuple[ObjectDefinition, ...]:
    """Compare old contracts while allowing only new optional inverse endpoints."""
    previous = {item.key: item for item in existing}
    additions, fields = _optional_inverse_additions(
        previous, {item.key: item for item in candidates}
    )
    normalized: list[ObjectDefinition] = []
    for item in candidates:
        document = type_cast("dict[str, object]", json.loads(item.snapshot))
        declared = type_cast("dict[str, object]", document["fields"])
        for field in fields.get(item.key, ()):
            declared.pop(field)
        relations = type_cast(
            "dict[str, dict[str, object]]", document.get("relations", {})
        )
        old = previous.get(item.key)
        old_source = type_cast(
            "dict[str, object]", json.loads(old.snapshot) if old else {}
        )
        old_relations = type_cast(
            "dict[str, dict[str, object]]", old_source.get("relations", {})
        )
        for key, relation in relations.items():
            added = additions.get((item.key, key))
            if not added:
                continue
            endpoints = type_cast("dict[str, object]", relation["targetEndpoints"])
            for target in added:
                endpoints.pop(target)
            if not endpoints and "targetEndpoints" not in old_relations.get(key, {}):
                relation.pop("targetEndpoints")
        normalized.append(replace(item, snapshot=json.dumps(document)))
    return tuple(normalized)
