"Publish through SchemaApplier on the caller's one existing UoW connection."

import json
from pathlib import Path
from typing import cast
from uuid import UUID

from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert

from mp_crm.core.access.crm_task_roots import CrmTaskRoots
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.errors import (
    ConfigurationConflictError,
    ConfigurationInvalidError,
    ConfigurationUnavailableError,
)
from mp_crm.core.configuration.i_source_archive import ISourceArchive
from mp_crm.core.configuration.json_source import canonical
from mp_crm.core.configuration.resource_validation import navigation
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.i_repository import IWorkflowRepository
from mp_crm.options.sources import parse_catalogs
from mp_crm.orm.calculations.locking import is_read_operation, lock_calculations
from mp_crm.orm.configuration.field_retirements import (
    prepare_retirements,
    strip_retirements,
)
from mp_crm.orm.configuration.option_guards import (
    validate_catalog_publication,
    validate_source_changes,
)
from mp_crm.orm.configuration.pipelines import prepare_pipelines
from mp_crm.orm.configuration.preference_defaults import (
    read_instance_preferences,
    write_instance_preferences,
)
from mp_crm.orm.configuration.removals import empty_schedule_field_ids, removal_options
from mp_crm.orm.configuration.tables import resources
from mp_crm.orm.configuration.workflow_resources import (
    apply_workflow_resources,
    changed_documents,
    workflow_resources,
)
from mp_crm.orm.execution.cache_revisions import read_revisions
from mp_crm.orm.execution.observer import action_change
from mp_crm.orm.presentation.layout_publication import (
    LayoutPlan,
    apply_layouts,
    prepare_layouts,
)
from mp_crm.orm.presentation.publication_runtime import PresentationPublicationRuntime
from mp_crm.orm.presentation.tables import layouts
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.restore_publication import workflow_restore_publication
from mp_crm.orm.workflows.schema_guard import validate_workflow_candidates
from mp_crm.pipelines.store import PipelineStore
from mp_crm.presentation.coloring import (
    coloring_payload,
    parse_coloring,
    validate_coloring,
)
from mp_crm.presentation.display_paths import LayoutDisplayPaths
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.presentation.layouts import KINDS, LayoutDocument, parse_layout
from mp_crm.presentation.mini_tables import validate_mini_table_references
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.registry import Registry
from mp_crm.records.removals import SchemaRemovals
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import crm_task_root_backfill, identity_table
from mp_crm.records.writer import RecordWriter


def _non_schema_changes(
    before: dict[str, object], after: dict[str, object]
) -> set[str]:
    changed = {
        key for key in before.keys() | after.keys() if before.get(key) != after.get(key)
    }
    return (
        changed
        if changed
        <= {
            "navigation",
            "layouts",
            "translations",
            "preferences",
            "workflows",
            "workflowActions",
        }
        else set()
    )


def _changed_layouts(
    payload: dict[str, object],
    definitions: list[ObjectDefinition],
    edits: dict[str, object],
) -> LayoutPlan:
    by_key = {item.key: item for item in definitions}
    paths = LayoutDisplayPaths(definitions)
    layouts_by_key = {
        (str(doc["entity"]), str(doc["kind"])): LayoutDocument(
            str(doc["entity"]), str(doc["kind"]), canonical(doc, aggregate=True)
        )
        for doc in cast("list[dict[str, object]]", payload["layouts"])
    }
    changed: list[LayoutDocument] = []
    removed: list[LayoutDocument] = []
    for address, raw in edits.items():
        _, key, _, filename = address.split("/")
        kind = filename.removesuffix(".json")
        if key not in by_key or kind not in KINDS or filename != f"{kind}.json":
            message = f"Unknown layout resource {address}"
            raise ConfigurationInvalidError(message)
        if raw is None:
            previous = layouts_by_key.pop((key, kind), None)
            if previous is None:
                raise ConfigurationConflictError
            removed.append(previous)
        else:
            if (
                not is_string_object(raw)
                or raw.get("entity") != key
                or raw.get("kind") != kind
            ):
                message = f"Layout identity does not match {address}"
                raise ConfigurationInvalidError(message)
            layout = parse_layout(raw, by_key[key], paths=paths)
            layouts_by_key[(key, kind)] = layout
            changed.append(layout)
    requested = tuple(layouts_by_key[key] for key in sorted(layouts_by_key))
    validate_mini_table_references(requested, definitions)
    payload["layouts"] = [doc.payload() for doc in requested]
    return LayoutPlan((), requested, tuple(changed), tuple(removed))


class ConfigurationRepository:
    def __init__(  # noqa: PLR0913 - injected publication collaborators
        self,
        uow: SqlAlchemyUnitOfWork,
        registry: Registry,
        applier: SchemaApplier,
        pipelines: PipelineStore,
        workflows: IWorkflowExecutionRepository,
        authors: IWorkflowRepository,
        roots: CrmTaskRoots,
        writer: RecordWriter,
    ) -> None:
        self._uow = uow
        self._registry = registry
        self._applier = applier
        self._pipelines, self._workflows = pipelines, workflows
        self._authors = authors
        self._roots, self._writer = roots, writer
        self._edit_baseline: (
            tuple[tuple[str | None, int, int], ConfigurationBundle] | None
        ) = None
        self._publication: PresentationPublicationRuntime | None = None

    def configure_publication(
        self, publication: PresentationPublicationRuntime
    ) -> None:
        self._publication = publication

    async def resources(self) -> dict[str, object]:
        if self._publication is not None and is_read_operation(self._uow.session):
            return (await self._publication.current()).resource_copy()
        row = (
            (
                await self._uow.session.execute(
                    select(resources).where(resources.c.singleton == 1)
                )
            )
            .mappings()
            .one()
        )
        return {
            "navigation": json.loads(str(row["navigation_json"])),
            "translations": json.loads(str(row["translations_json"])),
            "catalogs": json.loads(str(row["catalogs_json"])),
            "sourceDigest": row["source_digest"],
        }

    async def _edit_revision(self) -> tuple[str | None, int, int]:
        revisions = await read_revisions(self._uow.session)
        active = await self._uow.session.scalar(select(resources.c.source_digest))
        return active, revisions["metadata"], revisions["ui"]

    async def mark_source_digest(self, revision: str) -> None:
        await self._uow.session.execute(
            update(resources)
            .where(resources.c.singleton == 1)
            .values(source_digest=revision)
        )

    async def edit_baseline(self) -> ConfigurationBundle:
        revision = await self._edit_revision()
        if self._edit_baseline is not None and self._edit_baseline[0] == revision:
            return self._edit_baseline[1]
        return await self.export()

    def finalize_files_after_commit(
        self, sources: ISourceArchive, candidate: ConfigurationBundle
    ) -> None:
        async def finish() -> None:
            async def reconcile() -> None:
                await lock_calculations(self._uow.session)
                revision = await self._edit_revision()
                current = (
                    candidate
                    if revision[0] == candidate.digest
                    else await self.export()
                )
                await sources.recover(current)
                self._edit_baseline = (revision, current)

            await self._uow.execute(reconcile)

        self._uow.defer_after_success(finish)

    async def export(self) -> ConfigurationBundle:
        return await strip_retirements(
            self._uow.session, await self.export_operational()
        )

    async def export_operational(self) -> ConfigurationBundle:
        definitions = await self._registry.all(self._uow.session)
        sources = (
            await self._uow.session.execute(select(layouts.c.source_json))
        ).scalars()
        configuration = await self.resources()
        return ConfigurationBundle.parse(
            {
                "formatVersion": 4,
                **await workflow_resources(self._uow.session),
                "preferences": await read_instance_preferences(self._uow.session),
                "entities": [json.loads(item.snapshot) for item in definitions],
                "layouts": [json.loads(source) for source in sources],
                "navigation": configuration["navigation"],
                "translations": configuration["translations"],
                "catalogs": configuration["catalogs"],
                "pipelines": [
                    {
                        "objectKey": key,
                        "configuration": config.model_dump(mode="json", by_alias=True),
                    }
                    for key, _, config in await self._pipelines.all()
                ],
            },
            installed=True,
        )

    async def empty_schedule_field_ids(
        self, object_key: str, keys: frozenset[str]
    ) -> frozenset[UUID] | None:
        definition = await self._registry.get(self._uow.session, object_key)
        return await empty_schedule_field_ids(self._uow.session, definition, keys)

    async def save_authored_resource(
        self,
        current: ConfigurationBundle,
        sources: ISourceArchive,
        section: str,
        document: dict[str, object],
    ) -> None:
        value = current.payload()
        docs = {
            str(item["id"]): item
            for item in cast("list[dict[str, object]]", value[section])
        }
        key = str(document["id"])
        previous = docs.get(key)
        docs[key] = document
        value[section] = [docs[key] for key in sorted(docs)]
        candidate = ConfigurationBundle(canonical(value, aggregate=True))
        directory = "workflows" if section == "workflows" else "workflow-actions"
        await sources.prepare(
            current,
            candidate,
            dirty={Path(directory, f"{key}.json"): (previous, document)},
        )
        self.finalize_files_after_commit(sources, candidate)
        await self.mark_source_digest(candidate.digest)

    async def _table_coloring_source(
        self, object_key: str
    ) -> tuple[ObjectDefinition, dict[str, object] | None]:
        definition = await self._registry.get(self._uow.session, object_key)
        if definition.archived or definition.persistence != "physical":
            message = "Table coloring requires an active record object"
            raise ConfigurationInvalidError(message)
        raw = await self._uow.session.scalar(
            select(layouts.c.source_json).where(
                layouts.c.object_id == definition.id, layouts.c.kind == "list"
            )
        )
        return definition, None if raw is None else cast(
            "dict[str, object]", json.loads(raw)
        )

    async def table_coloring(self, object_key: str) -> dict[str, object]:
        definition, layout = await self._table_coloring_source(object_key)
        revision = await self._uow.session.scalar(select(resources.c.source_digest))
        if revision is None:
            raise ConfigurationUnavailableError
        legacy = coloring_payload(entity_ui(definition).table_coloring)
        return {
            "revision": revision,
            "coloring": legacy
            if layout is None
            else layout.get("tableColoring", legacy),
        }

    async def save_table_coloring(
        self,
        object_key: str,
        expected_revision: str,
        coloring: object,
        actor_id: UUID,
        sources: ISourceArchive,
    ) -> dict[str, object]:
        revision = await self._edit_revision()
        if revision[0] != expected_revision:
            raise ConfigurationConflictError
        definition, previous_layout = await self._table_coloring_source(object_key)
        spec = parse_coloring(coloring, readable_fields(definition))
        validate_coloring(spec, definition)
        normalized = coloring_payload(spec)
        legacy = coloring_payload(entity_ui(definition).table_coloring)
        previous = (
            legacy
            if previous_layout is None
            else previous_layout.get("tableColoring", legacy)
        )
        if previous == normalized:
            return {
                "revision": expected_revision,
                "coloring": normalized,
                "changed": False,
                "presentationOnly": True,
            }
        current = self._edit_baseline
        if current is None or current[0] != revision:
            # The SQL source receipt and journal fence authorize this checkpoint.
            # It keeps a cold publisher off the operational bundle export path.
            before = await sources.checkpoint()
            if before.digest != expected_revision:
                await sources.recover_pending(expected_revision)
                before = await sources.checkpoint()
        else:
            before = current[1]
        if before.digest != expected_revision:
            raise ConfigurationConflictError
        payload = before.payload()
        documents = cast("list[dict[str, object]]", payload["layouts"])
        authored_layout = next(
            (
                item
                for item in documents
                if item["entity"] == object_key and item["kind"] == "list"
            ),
            None,
        )
        if authored_layout != previous_layout:
            raise ConfigurationConflictError
        edit = {
            **(
                previous_layout
                if previous_layout is not None
                else {"formatVersion": 3, "entity": object_key, "kind": "list"}
            ),
            "tableColoring": normalized,
        }
        document = parse_layout(edit, definition)
        next_layout = document.payload()
        if authored_layout is not None:
            documents.remove(authored_layout)
        documents.append(next_layout)
        documents.sort(key=lambda item: (str(item["entity"]), str(item["kind"])))
        candidate = ConfigurationBundle(canonical(payload, aggregate=True))
        await apply_layouts(
            await self._uow.session.connection(),
            (definition,),
            LayoutPlan((), (document,), (document,), ()),
        )
        path = Path("objects", object_key, "layouts", "list.json")
        await sources.prepare(
            before, candidate, dirty={path: (authored_layout, next_layout)}
        )
        self.finalize_files_after_commit(sources, candidate)
        await self.mark_source_digest(candidate.digest)
        result = self._published(
            candidate,
            expected_revision,
            actor_id,
            changed=True,
            paths=[f"objects/{object_key}/views/table-coloring"],
        )
        return {
            "revision": result["revision"],
            "coloring": normalized,
            "changed": result["changed"],
            "presentationOnly": True,
        }

    async def save_presentation_resources(
        self,
        current: ConfigurationBundle,
        changes: dict[str, object],
        actor_id: UUID,
        sources: ISourceArchive,
    ) -> dict[str, object]:
        # The outer write operation already holds the common publication lock.
        value = current.payload()
        dirty: dict[Path, tuple[object | None, object | None]] = {}
        normalized = False
        if "navigation/main.json" in changes:
            entities = cast("list[dict[str, object]]", value["entities"])
            menu = navigation(
                changes["navigation/main.json"],
                {
                    str(item["key"])
                    for item in entities
                    if not item.get("serviceManaged")
                },
            )
            dirty[Path("navigation/main.json")] = (value["navigation"], menu)
            value["navigation"] = menu
            normalized = menu != changes["navigation/main.json"]
        layout_edits = {
            key: item for key, item in changes.items() if key != "navigation/main.json"
        }
        if layout_edits:
            owners = await self._registry.all(self._uow.session)
            previous = {
                (str(doc["entity"]), str(doc["kind"])): doc
                for doc in cast("list[dict[str, object]]", value["layouts"])
            }
            plan = _changed_layouts(value, owners, layout_edits)
            for doc in (*plan.changes, *plan.removals):
                dirty[Path("objects", doc.entity, "layouts", f"{doc.kind}.json")] = (
                    previous.get((doc.entity, doc.kind)),
                    doc.payload() if doc in plan.changes else None,
                )
            await apply_layouts(await self._uow.session.connection(), owners, plan)
            normalized |= any(
                doc.payload()
                != changes[f"objects/{doc.entity}/layouts/{doc.kind}.json"]
                for doc in plan.changes
            )
        candidate = ConfigurationBundle(canonical(value, aggregate=True))
        await sources.prepare(current, candidate, dirty=dirty)
        self.finalize_files_after_commit(sources, candidate)
        values = {"source_digest": candidate.digest}
        if "navigation/main.json" in changes:
            values["navigation_json"] = canonical(value["navigation"])
        await self._uow.session.execute(
            update(resources).where(resources.c.singleton == 1).values(**values)
        )
        result = self._published(
            candidate,
            current.digest,
            actor_id,
            changed=candidate.digest != current.digest,
            navigation_only=not layout_edits,
            paths=sorted(changes),
        )
        result["presentationOnly"] = True
        return result | {"bundle": value} if normalized else result

    async def preview(  # noqa: PLR0913 - explicit publication and retirement modes
        self,
        bundle: ConfigurationBundle,
        confirmed_field_ids: frozenset[UUID],
        *,
        manual: bool = False,
        destructive: bool = False,
        managed_owner: dict[str, str] | None = None,
        empty_schedule_fields: frozenset[UUID] = frozenset(),
    ) -> dict[str, object]:
        current = await self.export_operational()
        bundle = await prepare_retirements(
            self._uow.session, current, bundle, discover=manual, persist=False
        )
        before = current.payload()
        value = bundle.payload()
        for section in ("workflows", "workflowActions"):
            changed_documents(before, value, section)
        presentation = _non_schema_changes(before, value)
        if (
            presentation
            and not destructive
            and not confirmed_field_ids
            and managed_owner is None
            and not empty_schedule_fields
        ):
            await self._validate_workflow_publication(current, bundle, preview=True)
            result: dict[str, object] = {
                "navigationChanged": "navigation" in presentation,
                "translationsChanged": "translations" in presentation,
                "catalogsChanged": False,
                "pipelinesChanged": False,
                "newObjects": [],
                "changes": [],
                "deleteObjects": [],
                "destructiveDataDelete": False,
                "layoutChanges": [],
                "layoutRemovals": [],
                "dataChecked": False,
                "applied": False,
            }
            if "layouts" in presentation:
                layout_owners = await self._registry.all(self._uow.session)
                layout_plan = await prepare_layouts(
                    await self._uow.session.connection(),
                    layout_owners,
                    cast("list[object]", value["layouts"]),
                )
                result.update(layout_plan.payload())
            return result
        transfer = await prepare_pipelines(
            self._pipelines, self._workflows, bundle, before=current, preview=True
        )
        await validate_catalog_publication(
            self._uow.session,
            parse_catalogs(before["catalogs"]),
            bundle.catalogs,
            managed_owner=managed_owner,
            validated_catalog_ids=transfer.catalog_ids,
        )
        await validate_source_changes(
            self._uow.session,
            await self._registry.all(self._uow.session),
            bundle.definitions,
        )
        current_entities = cast("list[dict[str, object]]", before["entities"])
        next_entities = cast("list[dict[str, object]]", value["entities"])
        if not destructive and not {item["key"] for item in current_entities} <= {
            item["key"] for item in next_entities
        }:
            error_message = "Omitting an applied entity is not a delete operation"
            raise ConfigurationInvalidError(error_message)
        removals = SchemaRemovals(empty_schedule_fields=empty_schedule_fields)
        if destructive:
            confirmed_field_ids, removals = removal_options(
                await self._registry.all(self._uow.session),
                list(bundle.definitions),
            )
        next_layouts = cast("list[dict[str, object]]", value["layouts"])
        connection = await self._uow.session.connection()
        result = await self._applier.preview_definitions(
            connection,
            list(bundle.definitions),
            layout_sources=next_layouts,
            confirmed_field_ids=confirmed_field_ids,
            removals=removals,
            candidate_owners=transfer.owners,
        )
        return result | {
            "navigationChanged": value["navigation"] != before["navigation"],
            "translationsChanged": value["translations"] != before["translations"],
            "catalogsChanged": value["catalogs"] != before["catalogs"],
            "pipelinesChanged": value["pipelines"] != before["pipelines"],
        }

    async def activate(  # noqa: PLR0913 - explicit publication transaction inputs.
        self,
        bundle: ConfigurationBundle,
        expected_revision: str,
        actor_id: UUID,
        confirmed_field_ids: frozenset[UUID],
        *,
        manual: bool = False,
        allow_migration: bool = True,
        destructive: bool = False,
        managed_owner: dict[str, str] | None = None,
        empty_schedule_fields: frozenset[UUID] = frozenset(),
    ) -> dict[str, object]:
        current = await self.export_operational()
        logical = await strip_retirements(self._uow.session, current)
        if logical.digest != expected_revision:
            raise ConfigurationConflictError
        operational = await prepare_retirements(
            self._uow.session, current, bundle, discover=manual
        )
        result = await self.activate_operational(
            operational,
            current.digest,
            actor_id,
            confirmed_field_ids,
            logical_digest=bundle.digest,
            allow_migration=allow_migration,
            destructive=destructive,
            managed_owner=managed_owner,
            empty_schedule_fields=empty_schedule_fields,
        )
        return result | {"revision": bundle.digest, "sourceDigest": bundle.digest}

    async def _validate_workflow_publication(
        self, before: ConfigurationBundle, bundle: ConfigurationBundle, *, preview: bool
    ) -> None:
        restore = workflow_restore_publication.get()
        if (
            restore is not None
            or before.payload()["workflows"] != bundle.payload()["workflows"]
        ):
            await prepare_pipelines(
                self._pipelines, self._workflows, bundle, before=before, preview=preview
            )
        if restore is not None:
            await validate_workflow_candidates(
                await self._uow.session.connection(),
                before.definitions,
                bundle.definitions,
            )

    async def _stage_workflow_restore(
        self,
        before: ConfigurationBundle,
        bundle: ConfigurationBundle,
        *,
        validate: bool,
    ) -> None:
        restore = workflow_restore_publication.get()
        if restore is not None:
            await restore.write_rows()
        if validate:
            await self._validate_workflow_publication(before, bundle, preview=False)

    async def activate_operational(  # noqa: PLR0913 - explicit publication transaction inputs.
        self,
        bundle: ConfigurationBundle,
        expected_revision: str,
        actor_id: UUID,
        confirmed_field_ids: frozenset[UUID],
        *,
        logical_digest: str | None = None,
        allow_migration: bool = True,
        destructive: bool = False,
        managed_owner: dict[str, str] | None = None,
        empty_schedule_fields: frozenset[UUID] = frozenset(),
    ) -> dict[str, object]:
        # Application UoW already holds the common calculation/publication order.
        state = (
            (
                await self._uow.session.execute(
                    select(resources)
                    .where(resources.c.singleton == 1)
                    .with_for_update()
                )
            )
            .mappings()
            .one()
        )
        source_digest = (
            logical_digest if logical_digest is not None else state["source_digest"]
        )
        before = await self.export_operational()
        if before.digest != expected_revision:
            raise ConfigurationConflictError
        value = bundle.payload()
        await apply_workflow_resources(
            self._uow.session, self._authors, before.payload(), value
        )
        presentation = _non_schema_changes(before.payload(), value)
        await self._stage_workflow_restore(
            before,
            bundle,
            validate=bool(presentation) or before.digest == bundle.digest,
        )
        if (
            presentation
            and not destructive
            and not confirmed_field_ids
            and managed_owner is None
            and not empty_schedule_fields
        ):
            await self._apply_presentation(value, presentation, source_digest)
            return self._published(
                bundle,
                expected_revision,
                actor_id,
                changed=True,
                navigation_only=presentation == {"navigation"},
            )
        transfer = await prepare_pipelines(
            self._pipelines, self._workflows, bundle, before=before
        )
        await validate_catalog_publication(
            self._uow.session,
            before.catalogs,
            bundle.catalogs,
            managed_owner=managed_owner,
            validated_catalog_ids=transfer.catalog_ids,
        )
        await validate_source_changes(
            self._uow.session,
            await self._registry.all(self._uow.session),
            bundle.definitions,
        )
        changed = before.digest != bundle.digest
        if not changed and state["source_digest"] == source_digest:
            return {
                "revision": bundle.digest,
                "sourceDigest": bundle.digest,
                "changed": False,
                "applied": True,
            }
        value = bundle.payload()
        removals = SchemaRemovals(empty_schedule_fields=empty_schedule_fields)
        if destructive:
            confirmed_field_ids, removals = removal_options(
                await self._registry.all(self._uow.session),
                list(bundle.definitions),
            )
        connection = await self._uow.session.connection()
        for key, revision, config in transfer.changes:
            await self._pipelines.save(key, revision + 1, config)
        await self._applier.apply_definitions(
            connection,
            list(bundle.definitions),
            publication=PublicationOptions(
                allow_migration=allow_migration,
                layout_sources=cast("list[object]", value["layouts"]),
                confirmed_field_ids=confirmed_field_ids,
                removals=removals,
                option_catalogs=bundle.catalogs,
            ),
        )
        definitions = {item.key: item for item in bundle.definitions}
        for key, revision, config in transfer.changes:
            if revision == 0:
                await self._pipelines.initialize_existing(
                    definitions[key], config, actor_id
                )
            if managed_owner is None:
                action_change(
                    self._uow.session,
                    "pipeline.configure",
                    key,
                    None,
                    {"revision": revision + 1, "actorId": str(actor_id)},
                )
        previous = {item.key: item.snapshot for item in before.definitions}
        root_candidates = tuple(
            item
            for item in bundle.definitions
            if previous.get(item.key) != item.snapshot
            or any(key == item.key for key, _, _ in transfer.changes)
        )
        await self._publish_roots(root_candidates, actor_id)
        await self._update_preferences(before, value)
        await self._uow.session.execute(
            update(resources)
            .where(resources.c.singleton == 1)
            .values(
                navigation_json=canonical(value["navigation"]),
                translations_json=canonical(value["translations"], aggregate=True),
                source_digest=source_digest,
            )
        )
        if (await self.export_operational()).digest != bundle.digest:
            error_message = "Applied source differs from the prepared bundle"
            raise ConfigurationInvalidError(error_message)
        return self._published(bundle, expected_revision, actor_id, changed=changed)

    async def _update_preferences(
        self, before: ConfigurationBundle, value: dict[str, object]
    ) -> None:
        if value["preferences"] != before.payload()["preferences"]:
            await write_instance_preferences(self._uow.session, value["preferences"])

    async def _apply_presentation(
        self, value: dict[str, object], presentation: set[str], revision: str
    ) -> None:
        if "layouts" in presentation:
            layout_owners = await self._registry.all(self._uow.session)
            connection = await self._uow.session.connection()
            layout_plan = await prepare_layouts(
                connection, layout_owners, cast("list[object]", value["layouts"])
            )
            await apply_layouts(connection, layout_owners, layout_plan)
        if "preferences" in presentation:
            await write_instance_preferences(self._uow.session, value["preferences"])
        updates = {"source_digest": revision}
        if "translations" in presentation:
            updates["translations_json"] = canonical(
                value["translations"], aggregate=True
            )
        if "navigation" in presentation:
            updates["navigation_json"] = canonical(value["navigation"])
        await self._uow.session.execute(
            update(resources).where(resources.c.singleton == 1).values(**updates)
        )

    def _published(  # noqa: PLR0913 - explicit revision and audit scope
        self,
        bundle: ConfigurationBundle,
        expected_revision: str,
        actor_id: UUID,
        *,
        changed: bool,
        navigation_only: bool = False,
        paths: list[str] | None = None,
    ) -> dict[str, object]:
        action_change(
            self._uow.session,
            "configuration.publish",
            "Configuration",
            None,
            {
                "sourceDigest": bundle.digest,
                "previousRevision": expected_revision,
                "actorId": str(actor_id),
                "changed": changed,
                **({"navigationOnly": True} if navigation_only else {}),
                **({"presentationResources": paths} if paths else {}),
            },
        )
        if self._publication is not None:
            self._uow.defer_after_success(self._publication.changed)
        return {
            "revision": bundle.digest,
            "sourceDigest": bundle.digest,
            "changed": changed,
            "applied": True,
        }

    async def _publish_roots(
        self, root_candidates: tuple[ObjectDefinition, ...], actor_id: UUID
    ) -> None:
        eligible = tuple(
            item for item in root_candidates if entity_ui(item).task_deadline_field
        )
        if eligible:
            if await self._uow.session.scalar(
                select(func.has_table_privilege(identity_table.name, "INSERT"))
            ):
                await self._roots.publish(self._writer, eligible, actor_id)
            else:
                # The isolated publisher may request business records only through
                # the runtime writer. This intent commits alongside its schema.
                stmt = insert(crm_task_root_backfill).values(
                    [
                        {"object_key": item.key, "actor_id": actor_id}
                        for item in eligible
                    ]
                )
                await self._uow.session.execute(
                    stmt.on_conflict_do_update(
                        index_elements=[crm_task_root_backfill.c.object_key],
                        set_={"actor_id": stmt.excluded.actor_id, "after_id": None},
                    )
                )
