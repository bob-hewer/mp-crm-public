"""One explicit schema publication path for ordinary and system entities."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, cast

from sqlalchemy import func, select, update

from mp_crm.core.configuration.errors import (
    ConfigurationInvalidError,
    ConfigurationUnavailableError,
)
from mp_crm.core.configuration.json_source import canonical
from mp_crm.core.configuration.resource_validation import (
    translations as validate_translations,
)
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.execution.subscriptions import SubscriptionRegistry
from mp_crm.fields.contact_migration import contact_upgrade
from mp_crm.options.sources import catalog_payload
from mp_crm.orm import relation_unique_sets
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.calculations.publication import (
    finish_calculations,
    freeze_disabled_virtual,
    stage_frozen_values,
)
from mp_crm.orm.calculations.retype import (
    enqueue_expression_retypes,
    move_expression_state,
)
from mp_crm.orm.collaboration.schema import install_collaboration
from mp_crm.orm.configuration.phone_defaults import (
    install_phone_defaults,
    phone_defaults,
)
from mp_crm.orm.configuration.tables import resources
from mp_crm.orm.contact_field_upgrade import (
    convert_contact_columns,
    finish_contact_upgrade,
    migration_pending,
    record_contact_issue,
)
from mp_crm.orm.crm_task_root_upgrade import (
    clean_schedule_resources,
    existing_schedule_models,
    migrate_installed_task_outcomes,
    schedule_cleanup_resources,
)
from mp_crm.orm.execution.journal import publication_capture
from mp_crm.orm.execution.observer import action_change
from mp_crm.orm.execution.schema import ExecutionSchema
from mp_crm.orm.factory_schema import (
    FACTORY_METADATA,
    FactorySchemaOperation,
    FactorySchemaResult,
    factory_digest,
    load_factory_baseline,
    store_factory_baseline,
)
from mp_crm.orm.field_editing import install_field_editing
from mp_crm.orm.generated_drafts import move_draft_allocation
from mp_crm.orm.integrations.schema import IntegrationEventSchema
from mp_crm.orm.pipelines import install_pipelines
from mp_crm.orm.presentation.layout_publication import apply_layouts, prepare_layouts
from mp_crm.orm.presentation.layout_publication import digest as layout_digest
from mp_crm.orm.presentation.schema import PresentationSchema
from mp_crm.orm.push_tables import install_push
from mp_crm.orm.record_number_counters import initialize_number_counters
from mp_crm.orm.record_schema_ddl import (
    create_record_table,
    ensure_identity_actor_columns,
    ensure_identity_query_index,
    ensure_task_board_owners,
    ensure_trigram_extension,
    ensure_untitled_counter,
    evolve_record_table,
    migrate_field_presence,
    table_names,
)
from mp_crm.orm.relations.schema import (
    apply_relations,
    ensure_relation_storage,
    validate_relation_changes,
)
from mp_crm.orm.resource_examples import seed_resource_sections
from mp_crm.orm.schema_preflight import migration_objects, validate_plan
from mp_crm.orm.schema_removals import apply_removals
from mp_crm.orm.workflows.schema import WorkflowSchema
from mp_crm.pipelines.metadata import validate_managed_fields
from mp_crm.presentation.layout_source import load_layout_sources
from mp_crm.records.definitions import load_definitions
from mp_crm.records.errors import (
    DefinitionError,
    ValueValidationError,
    fail_conflict,
    fail_definition,
)
from mp_crm.records.metadata_publication import METADATA_POINTER
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.polymorphic_inverses import (
    inverse_field_labels,
    retire_polymorphic_inverses,
    with_inverse_labels,
    with_polymorphic_inverses,
)
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.removals import NO_REMOVALS, SchemaRemovals
from mp_crm.records.schema_lock import RECORD_SCHEMA_LOCK
from mp_crm.records.schema_plan import (
    SchemaPlan,
    identity_digest,
    prepare_plan,
    source_digest,
)
from mp_crm.records.storage import (
    SYSTEM_METADATA,
    ensure_publication_storage,
    fields_table,
    identity_table,
    objects_table,
    publication_table,
)
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference
from mp_crm.resources.source_repair import load_apply_sources

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Mapping, Sequence
    from pathlib import Path
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

    from mp_crm.core.cache.shared import SharedCache
    from mp_crm.orm.crm_task_root_upgrade import ScheduleRetirement
    from mp_crm.orm.presentation.layout_publication import LayoutPlan
    from mp_crm.pipelines.models import PipelineConfiguration
    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.registry import Registry

    CandidateValidation = Callable[
        [
            AsyncConnection,
            Sequence[ObjectDefinition],
            Sequence[ObjectDefinition],
        ],
        Awaitable[None],
    ]


def _layout_field_reference(name: str, item: object, keys: set[str]) -> bool:
    if name == "field":
        return isinstance(item, str) and item in keys
    if name in {"fields", "sidebar", "left", "columns", "cardFields", "calendarFields"}:
        return is_object_array(item) and any(
            isinstance(field, str) and field in keys for field in item
        )
    return (
        name in {"widths", "taskFieldScopes"}
        and is_string_object(item)
        and not keys.isdisjoint(item)
    )


def _layout_references_retired_field(
    value: object,
    keys: set[str],
    related_fields: Mapping[str, set[str]] | None = None,
) -> bool:
    """Check owner fields and related-view fields in separate scopes."""
    if not keys and not related_fields:
        return False
    if is_object_array(value):
        return any(
            _layout_references_retired_field(item, keys, related_fields)
            for item in value
        )
    if not is_string_object(value):
        return False
    for name, item in value.items():
        if name == "view" and value.get("kind") in ("field", "relation"):
            field = value.get("field")
            target_keys: set[str] = set()
            if isinstance(field, str) and related_fields is not None:
                target_keys = related_fields.get(field, set())
            if _layout_references_retired_field(item, target_keys):
                return True
            continue
        if _layout_field_reference(
            name, item, keys
        ) or _layout_references_retired_field(item, keys, related_fields):
            return True
    return False


def _retired_related_layout_fields(
    plan: SchemaPlan, retired: Mapping[str, set[str]]
) -> dict[str, dict[str, set[str]]]:
    related: dict[str, dict[str, set[str]]] = {}
    for relation in RelationGraph(plan.existing).declared():
        target_keys = {
            key for target in relation.targets for key in retired.get(target.key, set())
        }
        if target_keys:
            related.setdefault(relation.source.key, {})[relation.spec.source_field] = (
                target_keys
            )
        source_keys = retired.get(relation.source.key)
        if source_keys:
            for target in relation.targets:
                field = relation.spec.inverse_field(target.key)
                if field is not None:
                    related.setdefault(target.key, {})[field] = source_keys
    return related


def _check_retired_layouts(
    plan: SchemaPlan, resource_plan: LayoutPlan, field_ids: frozenset[UUID]
) -> None:
    if not field_ids:
        return
    retired: dict[str, set[str]] = {}
    for change in plan.changes:
        for field in change.deletions:
            if field.id in field_ids:
                retired.setdefault(change.definition.key, set()).add(field.key)
    related = _retired_related_layout_fields(plan, retired)
    for layout in resource_plan.requested:
        if _layout_references_retired_field(
            layout.payload(),
            retired.get(layout.entity, set()),
            related.get(layout.entity),
        ):
            fail_definition(
                "Saved layout references a retired inverse field: "
                f"{layout.entity}/{layout.kind}. "
                "Update its field references before upgrade."
            )


class SchemaApplier:
    def __init__(  # noqa: PLR0913 - composition owns cache and packaged-source boundaries.
        self,
        engine: AsyncEngine,
        registry: Registry,
        catalogue: SystemCatalogue | None = None,
        *,
        subscriptions: SubscriptionRegistry | None = None,
        publication_cache: SharedCache | None = None,
        protected_source_root: Path | None = None,
        candidate_validation: CandidateValidation | None = None,
    ) -> None:
        self._engine = engine
        self._registry = registry
        self._catalogue = catalogue if catalogue is not None else SystemCatalogue()
        self._subscriptions = (
            subscriptions if subscriptions is not None else SubscriptionRegistry()
        )
        self._publication_cache = publication_cache
        self._protected_source_root = protected_source_root
        self._candidate_validation = candidate_validation

    async def apply(
        self,
        source_directory: Path,
        *,
        expected_revision: str | None = None,
        expected_source_digest: str | None = None,
        expected_layout_revision: str | None = None,
        expected_layout_source_digest: str | None = None,
    ) -> list[str]:
        async with self._engine.begin() as connection:
            # Read and repair only this explicit source while holding the same
            # publisher locks as DDL. Preview and packaged factory reads never repair.
            await lock_calculations(connection)
            await connection.execute(
                select(func.pg_advisory_xact_lock(RECORD_SCHEMA_LOCK))
            )
            names = await connection.run_sync(table_names)
            installed = (
                await self._registry.all(connection)
                if set(SYSTEM_METADATA.tables) <= names
                else []
            )
            if (
                expected_revision is not None
                and source_digest(installed) != expected_revision
            ):
                fail_conflict(
                    "Applied schema changed since preview; prepare a new plan"
                )
            definitions = load_apply_sources(
                source_directory, installed, protected_root=self._protected_source_root
            )
            layouts = load_layout_sources(source_directory)
            await self.apply_definitions(
                connection,
                definitions,
                publication=PublicationOptions(
                    expected_revision=expected_revision,
                    expected_source_digest=expected_source_digest,
                    layout_sources=layouts,
                    expected_layout_revision=expected_layout_revision,
                    expected_layout_source_digest=expected_layout_source_digest,
                ),
            )
        return [item.key for item in definitions]

    async def preview(self, source_directory: Path) -> dict[str, object]:
        definitions = load_definitions(source_directory)
        async with self._engine.begin() as connection:
            return await self.preview_definitions(
                connection,
                definitions,
                layout_sources=load_layout_sources(source_directory),
            )

    async def preview_definitions(  # noqa: PLR0913 - explicit read-only publication inputs.
        self,
        connection: AsyncConnection,
        definitions: list[ObjectDefinition],
        *,
        layout_sources: Sequence[object] = (),
        confirmed_field_ids: frozenset[UUID] = frozenset(),
        removals: SchemaRemovals = NO_REMOVALS,
        candidate_owners: Mapping[str, PipelineConfiguration] | None = None,
    ) -> dict[str, object]:
        """Read-only preflight on the caller's connection, including existing data."""
        await lock_calculations(connection)
        await connection.execute(
            select(func.pg_advisory_xact_lock_shared(RECORD_SCHEMA_LOCK))
        )
        plan = await self._plan(
            connection,
            definitions,
            confirmed_field_ids=confirmed_field_ids,
            removals=removals,
        )
        await self._preflight(connection, plan, candidate_owners=candidate_owners)
        resource_plan = await prepare_layouts(
            connection,
            plan.candidates,
            layout_sources,
            existing_definitions=plan.existing,
        )
        _check_retired_layouts(plan, resource_plan, removals.inverse_fields)
        result = plan.payload() | resource_plan.payload()
        result["migrationObjects"] = await connection.run_sync(migration_objects, plan)
        result["dataChecked"] = True
        result["applied"] = False
        return result

    async def install_system(self, connection: AsyncConnection) -> None:
        """Reuse the caller's schema transaction; keep existing extension fields."""
        await self.reconcile_factory_schema(connection)

    def factory_schema_digest(self) -> str:
        return factory_digest(self._catalogue.definitions())

    async def upgrade_system_fields(
        self,
        connection: AsyncConnection | None = None,
    ) -> list[str]:
        """Compatible CLI wrapper; a supplied connection owns the whole transaction."""
        if connection is not None:
            return list(
                (await self.reconcile_factory_schema(connection)).changed_objects
            )
        async with self._engine.begin() as owned_connection:
            result = await self.reconcile_factory_schema(owned_connection)
        return list(result.changed_objects)

    async def reconcile_factory_schema(
        self,
        connection: AsyncConnection,
        *,
        rollback: bool = False,
    ) -> FactorySchemaResult:
        """Merge factory changes and their receipt in one owner transaction."""
        await self._prepare(connection)
        await connection.run_sync(FACTORY_METADATA.create_all)
        baseline = await load_factory_baseline(connection)
        existing = {item.key: item for item in await self._registry.all(connection)}
        await self._ensure_publication_stamp(connection, tuple(existing.values()))
        target = self._catalogue.definitions()
        if baseline is None:
            if rollback:
                fail_definition(
                    "Factory rollback requires a trusted installed baseline"
                )
            definitions = tuple(
                self._catalogue.add_missing_fields(existing[item.key])
                if item.key in existing
                else item
                for item in target
            )
            protected = target
            operations = tuple(
                FactorySchemaOperation(
                    item.key,
                    "add_object" if item.key not in existing else "adopt_factory",
                    item.key,
                )
                for item in definitions
            )
            action = "adopt" if existing else "create"
        else:
            merge = self._catalogue.reconcile_factory(
                tuple(existing.values()),
                baseline.definitions,
                baseline.retired,
            )
            definitions, protected, operations = (
                merge.definitions,
                merge.protected,
                merge.operations,
            )
            action = (
                "unchanged"
                if baseline.digest == self.factory_schema_digest()
                else "replace"
            )
        changed_by_key = {
            item.key: item
            for item in definitions
            if item.key not in existing or item.snapshot != existing[item.key].snapshot
        }
        cleaned, retired_inverse_fields = retire_polymorphic_inverses(
            tuple((existing | changed_by_key).values()), existing
        )
        completed = with_polymorphic_inverses(cleaned)
        changed_by_key = {
            item.key: item
            for item in completed
            if item.key not in existing or item.snapshot != existing[item.key].snapshot
        }
        schedules, retirements = await existing_schedule_models(
            connection, existing | changed_by_key
        )
        for item in schedules:
            changed_by_key[item.key] = item
        if changed_by_key or retirements:
            # The trusted three-way merge supplies the protected factory boundary;
            # ordinary UI publication retains the normal installed-schema guard.
            owner_applier = SchemaApplier(
                self._engine,
                self._registry,
                SystemCatalogue(protected, protect_installed=False),
                subscriptions=self._subscriptions,
                publication_cache=self._publication_cache,
                candidate_validation=self._candidate_validation,
            )
            await owner_applier._apply_factory_changes(
                connection,
                tuple(existing.values()),
                changed_by_key,
                retirements,
                retired_inverse_fields=retired_inverse_fields,
            )
        changed = list(changed_by_key.values())
        await migrate_installed_task_outcomes(
            connection, existing.get("Task"), changed, self._registry
        )
        if "ResourceSection" not in existing and any(
            item.key == "ResourceSection" for item in changed
        ):
            await seed_resource_sections(
                connection, await self._registry.get(connection, "ResourceSection")
            )
        await store_factory_baseline(connection, target, protected)
        if not rollback and await migration_pending(connection):
            contact_changes = await self._upgrade_contacts(connection)
            changed.extend(contact_changes)
        return FactorySchemaResult(
            tuple(item.key for item in changed),
            operations,
            action,
            None if baseline is None else baseline.digest,
            self.factory_schema_digest(),
        )

    async def _upgrade_contacts(
        self, connection: AsyncConnection
    ) -> list[ObjectDefinition]:
        current = await self._registry.all(connection)
        country = await connection.scalar(select(phone_defaults.c.default_country))
        upgrade = contact_upgrade(current, current, country)
        changes = [
            item
            for item, before in zip(upgrade.definitions, current, strict=True)
            if item.snapshot != before.snapshot
        ]
        if changes:
            await self.apply_definitions(
                connection,
                changes,
                publication=PublicationOptions(
                    contact_conversion_ids=upgrade.field_ids
                ),
            )
        for definition, field, reason in upgrade.skipped:
            await connection.run_sync(
                record_contact_issue, definition, field, None, None, reason
            )
        await finish_contact_upgrade(connection)
        return changes

    async def _apply_factory_changes(
        self,
        connection: AsyncConnection,
        existing: tuple[ObjectDefinition, ...],
        changes: dict[str, ObjectDefinition],
        retirements: list[ScheduleRetirement],
        *,
        retired_inverse_fields: frozenset[UUID] = frozenset(),
    ) -> None:
        original = (
            await schedule_cleanup_resources(connection, existing)
            if retirements
            else None
        )
        existing_layouts = cast("list[object]", original["layouts"]) if original else []
        removed: dict[str, set[str]] = {}
        ids: frozenset[UUID] = frozenset()
        layout_sources: list[object] | None = None
        for item in retirements:
            key = item.hidden.key
            empty = item.empty
            changes[key] = item.hidden
            if empty and original is not None:
                try:
                    cleaned = clean_schedule_resources(
                        original, removed | {key: empty.keys}
                    )
                    layouts = cast("list[object]", cleaned["layouts"])
                    proposed = changes | {key: empty.definition}
                    await self.preview_definitions(
                        connection,
                        list(proposed.values()),
                        layout_sources=layouts,
                        removals=SchemaRemovals(
                            empty_schedule_fields=ids | empty.ids,
                            inverse_fields=retired_inverse_fields,
                        ),
                    )
                except (
                    ConfigurationInvalidError,
                    DefinitionError,
                    ValueValidationError,
                ):
                    pass
                else:
                    changes[key] = empty.definition
                    ids |= empty.ids
                    removed[key] = empty.keys
                    layout_sources = layouts
                    continue
            if item.archived:
                try:
                    await self.preview_definitions(
                        connection,
                        list((changes | {key: item.archived}).values()),
                        layout_sources=(
                            existing_layouts
                            if layout_sources is None
                            else layout_sources
                        ),
                        removals=SchemaRemovals(
                            empty_schedule_fields=ids,
                            inverse_fields=retired_inverse_fields,
                        ),
                    )
                except (
                    ConfigurationInvalidError,
                    DefinitionError,
                    ValueValidationError,
                ):
                    # Keep an actively referenced field available to its consumers.
                    pass
                else:
                    changes[key] = item.archived
        await self.apply_definitions(
            connection,
            list(changes.values()),
            publication=PublicationOptions(
                layout_sources=layout_sources,
                removals=SchemaRemovals(
                    empty_schedule_fields=ids,
                    inverse_fields=retired_inverse_fields,
                ),
            ),
        )
        await self._clean_factory_translations(
            connection, existing, removed, retired_inverse_fields
        )

    async def _clean_factory_translations(
        self,
        connection: AsyncConnection,
        existing: Sequence[ObjectDefinition],
        removed: dict[str, set[str]],
        retired_inverse_fields: frozenset[UUID],
    ) -> None:
        """Clean only certified retirements within the factory transaction."""
        for definition in existing:
            keys = {
                field.key
                for field in definition.fields
                if field.id in retired_inverse_fields
            }
            if keys:
                removed.setdefault(definition.key, set()).update(keys)
        if not removed:
            return

        # Read after publication: retain labels created in this same migration.
        raw = await connection.scalar(select(resources.c.translations_json))
        before = json.loads(raw or "{}")
        after = clean_schedule_resources(
            {"layouts": [], "translations": before}, removed
        )["translations"]
        current = await self._registry.all(connection)
        validate_translations(
            after, {item.key: {field.key for field in item.fields} for item in current}
        )
        if after != before:
            await connection.execute(
                update(resources)
                .where(resources.c.singleton == 1)
                .values(translations_json=canonical(after))
            )

    async def _prepare(self, connection: AsyncConnection) -> None:
        await lock_calculations(connection)
        await connection.execute(select(func.pg_advisory_xact_lock(RECORD_SCHEMA_LOCK)))
        await install_phone_defaults(connection)
        await ExecutionSchema.install(connection)
        await WorkflowSchema.install(connection)
        await connection.run_sync(SYSTEM_METADATA.create_all)
        await connection.run_sync(ensure_untitled_counter)
        await IntegrationEventSchema.install(connection)
        await connection.run_sync(ensure_publication_storage)
        await connection.run_sync(ensure_identity_actor_columns)
        await connection.run_sync(ensure_task_board_owners)
        await connection.run_sync(ensure_identity_query_index)
        await install_collaboration(connection)
        await install_push(connection)
        await install_field_editing(connection)
        await install_pipelines(connection)

    async def upgrade_storage(self, connection: AsyncConnection) -> None:
        """Upgrade shared storage as install does, without republishing defaults."""
        await lock_calculations(connection)
        await connection.execute(select(func.pg_advisory_xact_lock(RECORD_SCHEMA_LOCK)))
        names = await connection.run_sync(table_names)
        if not {objects_table.name, fields_table.name, identity_table.name} <= names:
            fail_definition("Partial system registry requires explicit repair")
        await self._prepare(connection)
        await connection.run_sync(
            ensure_relation_storage,
            RelationGraph(await self._registry.all(connection)),
        )
        await self._ensure_publication_stamp(
            connection, await self._registry.all(connection)
        )

    async def _ensure_publication_stamp(
        self,
        connection: AsyncConnection,
        existing: Sequence[ObjectDefinition],
    ) -> AppliedPublicationStamp | None:
        current = await self._registry.publication_stamp(connection, strict=True)
        source = source_digest(existing)
        identity = identity_digest(existing)
        if current is not None:
            if (
                current.source_revision != source
                or current.identity_revision != identity
            ):
                fail_definition(
                    "Applied publication marker disagrees with the registry"
                )
            return current
        # A fresh install publishes its final nonempty domain at generation one,
        # rather than first manufacturing an empty-domain publication.
        if not existing:
            return None
        stamp = AppliedPublicationStamp(1, source, identity)
        await self._store_publication_stamp(connection, stamp, insert=True)
        return stamp

    async def _advance_publication_stamp(
        self,
        connection: AsyncConnection,
        candidates: Sequence[ObjectDefinition],
        current: AppliedPublicationStamp | None,
    ) -> None:
        source = source_digest(candidates)
        identity = identity_digest(candidates)
        if current is not None and (
            current.source_revision == source and current.identity_revision == identity
        ):
            return
        stamp = AppliedPublicationStamp(
            1 if current is None else current.generation + 1, source, identity
        )
        await self._store_publication_stamp(connection, stamp, insert=current is None)

    @staticmethod
    async def _store_publication_stamp(
        connection: AsyncConnection, stamp: AppliedPublicationStamp, *, insert: bool
    ) -> None:
        values = {
            "singleton": True,
            "format_version": stamp.format_version,
            "generation": stamp.generation,
            "source_revision": stamp.source_revision,
            "identity_revision": stamp.identity_revision,
        }
        statement = (
            publication_table.insert()
            if insert
            else update(publication_table).where(
                publication_table.c.singleton.is_(True)
            )
        )
        await connection.execute(statement.values(**values))

    async def _plan(  # noqa: PLR0913 - native plan inputs and release conversion proof
        self,
        connection: AsyncConnection,
        definitions: list[ObjectDefinition],
        *,
        expected_revision: str | None = None,
        confirmed_field_ids: frozenset[UUID] = frozenset(),
        removals: SchemaRemovals = NO_REMOVALS,
        contact_conversion_ids: frozenset[UUID] = frozenset(),
    ) -> SchemaPlan:
        names = await connection.run_sync(table_names)
        required = set(SYSTEM_METADATA.tables)
        present = names & required
        if present and present != required:
            fail_definition("Partial system registry requires explicit repair")
        existing = await self._registry.all(connection) if present else []
        return prepare_plan(
            existing,
            definitions,
            names,
            self._catalogue,
            expected_revision=expected_revision,
            confirmed_field_ids=confirmed_field_ids,
            removals=removals,
            contact_conversion_ids=contact_conversion_ids,
        )

    async def _preflight(
        self,
        connection: AsyncConnection,
        plan: SchemaPlan,
        *,
        candidate_owners: Mapping[str, PipelineConfiguration] | None = None,
    ) -> None:
        if self._candidate_validation is not None:
            await self._candidate_validation(connection, plan.existing, plan.candidates)
        await validate_managed_fields(
            connection, tuple(plan.candidates), candidate_owners=candidate_owners
        )
        await connection.run_sync(validate_plan, plan)
        await connection.run_sync(
            validate_relation_changes,
            RelationGraph(plan.existing),
            RelationGraph(plan.candidates),
        )

    async def apply_definitions(
        self,
        connection: AsyncConnection,
        definitions: list[ObjectDefinition],
        *,
        publication: PublicationOptions | None = None,
    ) -> None:
        options = publication if publication is not None else PublicationOptions()
        async with publication_capture(connection, self._subscriptions):
            await self._apply_definitions(connection, definitions, publication=options)
            self._registry.invalidate(connection)

    async def _publish_option_catalogs(
        self, connection: AsyncConnection, publication: PublicationOptions
    ) -> None:
        if publication.option_catalogs is None:
            return
        await connection.execute(
            update(resources)
            .where(resources.c.singleton == 1)
            .values(
                catalogs_json=json.dumps(
                    catalog_payload(publication.option_catalogs),
                    sort_keys=True,
                    separators=(",", ":"),
                )
            )
        )
        self._registry.invalidate(connection)

    async def _apply_definitions(
        self,
        connection: AsyncConnection,
        definitions: list[ObjectDefinition],
        *,
        publication: PublicationOptions,
    ) -> None:
        "Prepare/check/DDL/registry/activation all share the publication transaction."
        expected_revision = publication.expected_revision
        expected_source_digest = publication.expected_source_digest
        layout_sources = publication.layout_sources
        expected_layout_revision = publication.expected_layout_revision
        expected_layout_source_digest = publication.expected_layout_source_digest
        await lock_calculations(connection)
        await connection.execute(select(func.pg_advisory_xact_lock(RECORD_SCHEMA_LOCK)))
        plan = await self._plan(
            connection,
            definitions,
            expected_revision=expected_revision,
            confirmed_field_ids=publication.confirmed_field_ids,
            removals=publication.removals,
            contact_conversion_ids=publication.contact_conversion_ids,
        )
        # The locked snapshot revision was checked before candidate planning.
        if (
            expected_source_digest is not None
            and expected_source_digest != source_digest(definitions)
        ):
            fail_conflict(
                "Source definitions changed since preview; prepare a new plan"
            )
        await self._preflight(connection, plan)
        resource_plan = await prepare_layouts(
            connection,
            plan.candidates,
            layout_sources,
            existing_definitions=plan.existing,
        )
        _check_retired_layouts(plan, resource_plan, publication.removals.inverse_fields)
        if (
            expected_layout_revision is not None
            and expected_layout_revision != layout_digest(resource_plan.before)
        ):
            fail_conflict("Applied layouts changed since preview")
        if (
            expected_layout_source_digest is not None
            and expected_layout_source_digest != layout_digest(resource_plan.requested)
        ):
            fail_conflict("Layout source changed since preview")
        if (
            self._publication_cache is not None
            and not await self._publication_cache.invalidate(METADATA_POINTER)
        ):
            # The exclusive calculation gate prevents any old producer from
            # renewing readiness. If withdrawal is unconfirmed, do not do DDL.
            raise ConfigurationUnavailableError
        if not publication.allow_migration:
            migration = await connection.run_sync(migration_objects, plan)
            if migration:
                message = "Metadata requires a schema rebuild: " + ", ".join(migration)
                raise ConfigurationInvalidError(message)
            await self._activate_compatible(
                connection, plan, publication, resource_plan
            )
            return
        await self._migrate_definitions(
            connection, plan, definitions, publication, resource_plan
        )

    async def _migrate_definitions(
        self,
        connection: AsyncConnection,
        plan: SchemaPlan,
        definitions: list[ObjectDefinition],
        publication: PublicationOptions,
        resource_plan: LayoutPlan,
    ) -> None:
        previous_sets = relation_unique_sets.definitions(plan.existing)
        candidate_sets = relation_unique_sets.definitions(plan.candidates)
        for obsolete in relation_unique_sets.changes(candidate_sets, previous_sets):
            await connection.run_sync(relation_unique_sets.remove, obsolete)
        frozen = await freeze_disabled_virtual(connection, plan)
        await self._prepare(connection)
        stamp = await self._ensure_publication_stamp(connection, plan.existing)
        await self._publish_option_catalogs(connection, publication)
        if any(
            index.method == "gin_trgm" for item in definitions for index in item.indexes
        ):
            await connection.run_sync(ensure_trigram_extension)
        for definition in plan.new:
            await self._registry.save(connection, definition)
            await connection.run_sync(create_record_table, definition)
            await initialize_number_counters(connection, definition, definition.fields)
        await apply_removals(connection, plan)
        presence_changes: set[RecordReference] = set()
        country = (
            await connection.scalar(select(phone_defaults.c.default_country))
            if publication.contact_conversion_ids
            else None
        )
        for change in plan.changes:
            presence_changes.update(
                await connection.run_sync(migrate_field_presence, change.before)
            )
            if change.definition.snapshot == change.before.snapshot and not any(
                item.native_option_keys_changed or item.contact_projection
                for item in change.updates
            ):
                continue
            converted_records = await connection.run_sync(
                convert_contact_columns, change, country
            )
            presence_changes.update(
                RecordReference(change.definition.key, record_id)
                for record_id in converted_records
            )
            await connection.run_sync(evolve_record_table, change)
            await self._registry.revise(
                connection,
                change.definition,
                change.additions,
                change.deletions,
                expression_retypes=change.expression_retypes,
            )
            moved = {item.after.id for item in change.expression_retypes}
            await initialize_number_counters(
                connection,
                change.definition,
                tuple(field for field in change.additions if field.id not in moved),
            )
            for retype in change.expression_retypes:
                await move_expression_state(connection, retype)
                await move_draft_allocation(
                    connection, change.definition.id, retype.before.id, retype.after.id
                )

            presence_changes.update(
                await connection.run_sync(migrate_field_presence, change.definition)
            )
        frozen_changes = await stage_frozen_values(connection, plan, frozen)
        await connection.run_sync(
            apply_relations,
            RelationGraph(plan.existing),
            RelationGraph(plan.candidates),
        )
        for added in relation_unique_sets.changes(previous_sets, candidate_sets):
            await connection.run_sync(relation_unique_sets.install, added)
        await PresentationSchema.install(connection)
        await apply_layouts(connection, plan.candidates, resource_plan)
        await finish_calculations(connection, plan, frozen_changes | presence_changes)
        await enqueue_expression_retypes(connection, plan)
        await self._publish_inverse_labels(connection, plan)
        await self._advance_publication_stamp(connection, plan.candidates, stamp)
        changed_keys = [item.key for item in plan.new] + [
            item.definition.key
            for item in plan.changes
            if source_digest((item.definition,)) != source_digest((item.before,))
        ]
        changed_keys = sorted(
            set(changed_keys)
            | {item.key for item in plan.removed}
            | {item.object_key for item in presence_changes}
        )
        if changed_keys:
            action_change(
                connection,
                "schema.publish",
                "Schema",
                None,
                {
                    "objects": sorted(changed_keys),
                    "previousRevision": plan.revision,
                    "sourceDigest": source_digest(definitions),
                    "normalizedRecords": len(presence_changes),
                },
            )

    async def _activate_compatible(
        self,
        connection: AsyncConnection,
        plan: SchemaPlan,
        publication: PublicationOptions,
        layouts: LayoutPlan,
    ) -> None:
        stamp = await self._ensure_publication_stamp(connection, plan.existing)
        frozen = await freeze_disabled_virtual(connection, plan)
        await self._publish_option_catalogs(connection, publication)
        changed: list[str] = []
        for change in plan.changes:
            if change.before.snapshot != change.definition.snapshot:
                await self._registry.revise(connection, change.definition, (), ())
                changed.append(change.definition.key)
        rows = await stage_frozen_values(connection, plan, frozen)
        await apply_layouts(connection, plan.candidates, layouts)
        await finish_calculations(connection, plan, rows)
        await self._publish_inverse_labels(connection, plan)
        await self._advance_publication_stamp(connection, plan.candidates, stamp)
        if changed:
            action_change(
                connection,
                "schema.publish",
                "Schema",
                None,
                {
                    "objects": sorted(changed),
                    "previousRevision": plan.revision,
                    "sourceDigest": source_digest(plan.requested),
                },
            )

    @staticmethod
    async def _publish_inverse_labels(
        connection: AsyncConnection, plan: SchemaPlan
    ) -> None:
        labels = inverse_field_labels(plan.candidates, plan.existing)
        if not labels or resources.name not in await connection.run_sync(table_names):
            return
        raw = await connection.scalar(select(resources.c.translations_json))
        before = json.loads(raw or "{}")
        after = with_inverse_labels(before, labels)
        if before != after:
            await connection.execute(
                update(resources).values(translations_json=canonical(after))
            )
