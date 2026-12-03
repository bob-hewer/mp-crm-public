"""Validate portable owners before the common schema publication transaction."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, cast
from uuid import UUID

from sqlalchemy import select

from mp_crm.core.workflows.authored_resources import (
    WorkflowDocuments,
    pipeline_hook_object,
)
from mp_crm.options.models import managed_catalog_identity, managed_item_identity
from mp_crm.options.sources import catalog_payload, source_for_field
from mp_crm.orm.workflows.restore_publication import workflow_restore_publication
from mp_crm.orm.workflows.tables import workflows as workflow_table
from mp_crm.pipelines.catalog import managed_catalog
from mp_crm.pipelines.metadata import policy_revision
from mp_crm.pipelines.validation import (
    PipelineWorkflowLookup,
    merge_configuration,
    validate_configuration,
)
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from mp_crm.core.configuration.bundle import ConfigurationBundle
    from mp_crm.core.workflows.i_execution_repository import (
        IWorkflowExecutionRepository,
    )
    from mp_crm.pipelines.models import PipelineConfiguration
    from mp_crm.pipelines.store import PipelineStore
    from mp_crm.records.models import ObjectDefinition


@dataclass(frozen=True, slots=True)
class PipelineTransfer:
    owners: dict[str, PipelineConfiguration]
    changes: tuple[tuple[str, int, PipelineConfiguration], ...]
    catalog_ids: frozenset[UUID]


@dataclass(frozen=True, slots=True)
class _CandidateWorkflowLookup:
    installed: PipelineWorkflowLookup
    owners: dict[UUID, str | None]

    async def accepts_pipeline_hook(self, workflow_id: UUID, object_key: str) -> bool:
        if workflow_id in self.owners:
            return self.owners[workflow_id] == object_key
        return await self.installed.accepts_pipeline_hook(workflow_id, object_key)


async def _preview_workflow_lookup(
    store: PipelineStore,
    installed: PipelineWorkflowLookup,
    candidate: ConfigurationBundle,
) -> PipelineWorkflowLookup:
    restore = workflow_restore_publication.get()
    if restore is not None:
        return _CandidateWorkflowLookup(installed, restore.hook_objects)
    drafts = {
        UUID(str(item["id"])): pipeline_hook_object(item["draft"])
        for item in cast("WorkflowDocuments", candidate.payload()["workflows"])
    }
    if not drafts:
        return installed
    published = await store.uow.session.scalars(
        select(workflow_table.c.id).where(
            workflow_table.c.id.in_(drafts),
            workflow_table.c.published_version_id.is_not(None),
        )
    )
    for key in published:
        drafts.pop(key)
    return _CandidateWorkflowLookup(installed, drafts)


def _validate_candidate(
    current: PipelineConfiguration,
    candidate: PipelineConfiguration,
    used: set[tuple[UUID, UUID]],
    definition: ObjectDefinition,
    previous: ObjectDefinition | None,
) -> None:
    source = source_for_field(definition.field(candidate.status_field))
    if source.kind == "catalog" and (
        source.identity
        != str(managed_catalog_identity(definition.key, candidate.status_field))
        or source.owner
        != {
            "kind": "pipeline",
            "objectKey": definition.key,
            "statusField": candidate.status_field,
        }
    ):
        fail_definition("Pipeline status requires its own managed catalog source")
    merged = merge_configuration(current, candidate, used)
    protected = {
        model.id: set(model.protected_stage_ids) for model in candidate.pipelines
    }
    if candidate != current and any(
        not set(model.protected_stage_ids) <= protected[model.id]
        for model in merged.pipelines
    ):
        fail_definition("Portable pipeline must preserve protected stage identities")
    marker = definition.field(candidate.status_field).config.get(
        "pipelinePolicyRevision"
    )
    marker_required = (bool(current.pipelines) and candidate != current) or (
        previous is not None
        and previous.field(current.status_field).config.get("pipelinePolicyRevision")
        is not None
    )
    if (marker_required or marker is not None) and marker != policy_revision(candidate):
        fail_definition("Changed pipeline owner requires its matching policy revision")


async def prepare_pipelines(
    store: PipelineStore,
    workflows: IWorkflowExecutionRepository,
    after: ConfigurationBundle,
    *,
    before: ConfigurationBundle,
    preview: bool = False,
) -> PipelineTransfer:
    installed = {key: (revision, config) for key, revision, config in await store.all()}
    owners = {item.object_key: item.configuration for item in after.pipelines}
    if not installed.keys() <= owners.keys():
        fail_definition("Pipeline owners cannot be omitted; deactivate models instead")
    compiled = after.definitions
    previous = {item.key: item for item in before.definitions}
    definitions = {item.key: item for item in compiled}
    lookup = (
        await _preview_workflow_lookup(store, workflows, after)
        if preview and owners
        else workflows
    )
    changes: list[tuple[str, int, PipelineConfiguration]] = []
    for key, candidate in owners.items():
        revision, current = await store.get(key)
        _validate_candidate(
            current,
            candidate,
            await store.used(key),
            definitions[key],
            previous.get(key) if current.pipelines else None,
        )
        await validate_configuration(
            candidate,
            definitions[key],
            lookup,
            definitions=compiled,
        )
        if candidate != current:
            changes.append((key, revision, candidate))
    changed_keys = {key for key, _, _ in changes}
    authorized: set[UUID] = set()
    for catalog in after.catalogs:
        owner = catalog.owner
        if owner is None:
            continue
        config = owners.get(owner.object_key)
        if config is None or config.status_field != owner.status_field:
            fail_definition("Managed catalog requires its matching pipeline owner")
        identity = managed_catalog_identity(owner.object_key, owner.status_field)
        definition = definitions[owner.object_key]
        source = source_for_field(definition.field(config.status_field))
        existing_owner = owner.object_key in installed
        projected = managed_catalog(
            previous[owner.object_key] if existing_owner else definition,
            config,
            before.catalogs if existing_owner else after.catalogs,
        )
        if (
            catalog.id != identity
            or source.kind != "catalog"
            or source.identity != str(identity)
            or any(
                item.id != managed_item_identity(identity, item.key)
                for item in catalog.items
            )
            or catalog_payload((catalog,)) != catalog_payload((projected,))
        ):
            fail_definition("Managed catalog must exactly project its pipeline stages")
        if owner.object_key in changed_keys:
            authorized.add(identity)
    # A ref without its catalog is rejected by the ordinary field compiler. A local
    # legacy owner remains portable, and its exact inline projection is checked by
    # the shared managed-field preflight.
    return PipelineTransfer(owners, tuple(changes), frozenset(authorized))
