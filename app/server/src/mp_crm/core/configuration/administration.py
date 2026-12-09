"Administrator-only full-bundle plan/publish/export with one schema activation path."

import json
from pathlib import Path
from typing import cast
from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.errors import (
    ConfigurationConflictError,
    ConfigurationInvalidError,
    SchemaRebuildRequiredError,
)
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.i_source_archive import ISourceArchive
from mp_crm.core.configuration.json_source import canonical
from mp_crm.core.configuration.lifecycle import LifecycleCommand, lifecycle_bundle
from mp_crm.core.configuration.resource_documents import (
    payload_from_files,
    resource_files,
)
from mp_crm.core.configuration.schedules import prune_unused_schedules
from mp_crm.core.configuration.workflow_access import (
    DIRECTORIES,
    authorize_payload,
    visible_payload,
)
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.records.crm_task_root import schedule_candidate
from mp_crm.records.errors import DefinitionError
from mp_crm.records.field_settings import (
    changed_property,
    normalized_field_settings,
    require_protected_field,
)
from mp_crm.records.metadata_protection import (
    omit_allowed_removals,
    omit_declared_overrides,
    validate_generated_fields,
)
from mp_crm.records.operation_scope import record_operation
from mp_crm.records.polymorphic_inverses import incoming_polymorphic_fields
from mp_crm.records.source_types import (
    FieldTypeEdit,
    field_type_edits,
    restored_type_documents,
)
from mp_crm.records.system_catalogue import (
    SystemCatalogue,
    omit_editable_field_settings,
    omit_editable_view_settings,
)


def _managed_resources(
    bundle: ConfigurationBundle, factory: dict[str, dict[str, object]]
) -> dict[str, object]:
    document = bundle.payload()
    entities = {
        str(item["key"]): item
        for item in cast("list[dict[str, object]]", document["entities"])
        if item.get("serviceManaged")
    }
    definitions = {definition.key: definition for definition in bundle.definitions}
    incoming = incoming_polymorphic_fields(tuple(definitions.values()))
    for key, entity in entities.items():
        omit_declared_overrides(entity, factory.get(key, {}))
        entity.pop("feedEnabled", None)
        omit_editable_view_settings(entity)
        omit_editable_field_settings(entity, definitions[key])
        fields = cast("dict[str, object]", entity["fields"])
        for field in incoming.get(key, ()):
            fields.pop(field, None)
        relations = cast("dict[str, object]", entity.get("relations", {}))
        for relation in definitions[key].relations:
            if relation.task_contexts and is_string_object(
                raw := relations.get(relation.key)
            ):
                raw.pop("targetEndpoints", None)
    return {
        "entities": entities,
        "pipelines": [
            item
            for item in cast("list[dict[str, object]]", document["pipelines"])
            if item["objectKey"] in entities
        ],
    }


def _protect_managed(
    current: ConfigurationBundle,
    candidate: ConfigurationBundle,
    added_fields: frozenset[tuple[str, str]] = frozenset(),
    catalogue: SystemCatalogue | None = None,
) -> None:
    factory = (
        {item.key: json.loads(item.snapshot) for item in catalogue.definitions()}
        if catalogue
        else {}
    )
    before, after = (
        _managed_resources(current, factory),
        _managed_resources(candidate, factory),
    )
    old_entities = cast("dict[str, dict[str, object]]", before["entities"])
    new_entities = cast("dict[str, dict[str, object]]", after["entities"])
    omit_allowed_removals(old_entities, new_entities, factory)
    shipped = catalogue.managed_factory_fields() if catalogue and added_fields else {}
    for entity, key in added_fields:
        if entity not in old_entities or entity not in new_entities:
            continue
        previous = cast("dict[str, dict[str, object]]", old_entities[entity]["fields"])
        proposed = cast("dict[str, dict[str, object]]", new_entities[entity]["fields"])
        if key not in proposed or key in shipped.get(entity, ()):
            continue
        if key in previous:
            if (
                entity not in shipped
                or previous[key].get("archived")
                or proposed[key].get("archived")
                or "workflowService" in previous[key]
                or "workflowService" in proposed[key]
            ):
                continue
            del previous[key]
        del proposed[key]
    if before != after:
        changed = changed_property(before, after)
        message = f"Service object property '{changed}' is managed by the application"
        raise ConfigurationInvalidError(message)


def prepare_candidate_bundle(
    payload: object,
    current: ConfigurationBundle,
    *,
    added_fields: frozenset[tuple[str, str]] = frozenset(),
    catalogue: SystemCatalogue | None = None,
) -> tuple[ConfigurationBundle, tuple[FieldTypeEdit, ...]]:
    # Bound untrusted JSON before copying it. Only existing type values are ignored;
    # every other authored value still passes the ordinary bundle/publisher checks.
    canonical(payload, aggregate=True)
    documents = payload.get("entities") if is_string_object(payload) else None
    definitions = current.definitions
    edits = (
        field_type_edits(documents, definitions) if is_object_array(documents) else ()
    )
    managed = {item.key for item in definitions if item.service_managed}
    protected = {
        (item.key, field.key)
        for item in definitions
        for field in item.fields
        if field.config.get("pipelineRole") is not None
    }
    if catalogue is not None:
        protected.update(
            (key, field)
            for key, fields in catalogue.field_settings_policy(definitions).items()
            for field in fields
        )
    forbidden = tuple(
        edit
        for edit in edits
        if edit.object_key in managed or (edit.object_key, edit.field_key) in protected
    )
    if forbidden:
        edited = forbidden[0]
        message = (
            f"Field '{edited.object_key}.{edited.field_key}' property 'type' "
            "is managed by the application"
        )
        raise ConfigurationInvalidError(message)
    candidate = (
        {**payload, "entities": restored_type_documents(documents, edits)}
        if edits and is_string_object(payload) and is_object_array(documents)
        else payload
    )
    bundle = ConfigurationBundle.parse(
        schedule_candidate(candidate), previous=current.definitions
    )
    validate_generated_fields(current.definitions, bundle.definitions)
    _protect_pipeline_settings(current, bundle)
    _protect_managed(current, bundle, added_fields, catalogue)
    return bundle, edits


def _protect_pipeline_settings(
    current: ConfigurationBundle, candidate: ConfigurationBundle
) -> None:
    proposed = {item.key: item for item in candidate.definitions}
    for definition in current.definitions:
        keys = {
            field.key
            for field in definition.fields
            if field.config.get("pipelineRole") is not None
        }
        if not keys or definition.key not in proposed:
            continue
        before = cast(
            "dict[str, dict[str, object]]", json.loads(definition.snapshot)["fields"]
        )
        after = cast(
            "dict[str, dict[str, object]]",
            json.loads(proposed[definition.key].snapshot)["fields"],
        )
        for key in keys:
            # Pipeline settings own their generated options, formula and defaults;
            # schema preflight validates those against the selected owner graph.
            # Generic field settings may only change the shared presentation policy.
            generated = {"config", "defaultValue"}
            previous = normalized_field_settings(before[key], definition.field(key))
            proposed_field = next(
                (
                    field
                    for field in proposed[definition.key].fields
                    if field.key == key
                ),
                None,
            )
            next_settings = normalized_field_settings(
                after.get(key, {}), proposed_field
            )
            if not is_string_object(previous) or not is_string_object(next_settings):
                raise AssertionError
            require_protected_field(
                definition.key,
                key,
                {
                    name: value
                    for name, value in previous.items()
                    if name not in generated
                },
                {
                    name: value
                    for name, value in next_settings.items()
                    if name not in generated
                },
            )


def _presentation_path(name: str) -> bool:
    match name.split("/"):
        case ["navigation", "main.json"] | ["objects", _, "layouts", _]:
            return True
        case _:
            return False


class ConfigurationAdministration:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: AdministrativeAuthorization,
        repository: IConfigurationRepository,
        sources: ISourceArchive,
        catalogue: SystemCatalogue,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._repository = repository
        self._sources = sources
        self._catalogue = catalogue

    async def _authorize(self, actor_id: UUID, *, mutation: bool = False) -> None:
        await self._authorization.require(
            actor_id, "settings", "update" if mutation else "read"
        )

    async def export(self, actor_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorize(actor_id)
            bundle = await self._repository.export()
            return {
                "revision": bundle.digest,
                "bundle": await visible_payload(
                    self._authorization, actor_id, bundle.payload()
                ),
            }

        with record_operation(frozenset()):
            return await self._uow.execute(operation, read=True)

    async def table_coloring(
        self, actor_id: UUID, object_key: str
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorize(actor_id)
            return await self._repository.table_coloring(object_key)

        return await self._uow.execute(operation, read=True)

    async def save_table_coloring(
        self, actor_id: UUID, object_key: str, expected_revision: str, coloring: object
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorize(actor_id, mutation=True)
            return await self._repository.save_table_coloring(
                object_key, expected_revision, coloring, actor_id, self._sources
            )

        return await self._uow.execute(operation)

    async def save_resources(
        self,
        actor_id: UUID,
        revision: str,
        changes: dict[str, object],
        added_fields: frozenset[tuple[str, str]],
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorize(actor_id, mutation=True)
            current = await self._repository.edit_baseline()
            if current.digest != revision:
                raise ConfigurationConflictError
            if not added_fields and all(_presentation_path(name) for name in changes):
                result = await self._repository.save_presentation_resources(
                    current, changes, actor_id, self._sources
                )
                return await self._visible_result(actor_id, result)
            files = resource_files(current)
            for name, value in changes.items():
                path = Path(name)
                if path.parts and path.parts[0] in DIRECTORIES:
                    await self._authorization.require(
                        actor_id, DIRECTORIES[path.parts[0]], "read"
                    )
                if (
                    path.is_absolute()
                    or path.drive
                    or path.suffix != ".json"
                    or ".." in path.parts
                    or path.as_posix() != name
                    or "\\" in name
                ):
                    message = "Invalid metadata resource address"
                    raise ConfigurationInvalidError(message)
                if value is None:
                    if path not in files:
                        raise ConfigurationConflictError
                    del files[path]
                else:
                    files[path] = value
            payload = payload_from_files(files)
            await authorize_payload(
                self._authorization,
                actor_id,
                current.payload(),
                payload,
                redacted=False,
            )
            candidate, _ = prepare_candidate_bundle(
                payload, current, added_fields=added_fields, catalogue=self._catalogue
            )
            plan, effective, empty_fields = await self._preview_publication(
                current, candidate, frozenset()
            )
            await self._sources.prepare(current, effective)
            self._repository.finalize_files_after_commit(self._sources, effective)
            result = await self._repository.activate(
                effective,
                revision,
                actor_id,
                frozenset(),
                empty_schedule_fields=empty_fields,
                allow_migration=bool(plan.get("migrationObjects")),
            )
            if effective.payload() != payload:
                result["bundle"] = await visible_payload(
                    self._authorization, actor_id, effective.payload()
                )
            return result

        return await self._uow.execute(operation)

    async def _visible_result(
        self, actor_id: UUID, result: dict[str, object]
    ) -> dict[str, object]:
        payload = result.get("bundle")
        if is_string_object(payload):
            result["bundle"] = await visible_payload(
                self._authorization, actor_id, payload
            )
        return result

    async def apply_files(self, actor_id: UUID, *, rebuild: bool) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorize(actor_id, mutation=True)
            return await self._apply_files(actor_id, rebuild=rebuild)

        return await self._uow.execute(operation)

    async def _rebase_installed_bundle(self) -> str:
        installed = await self._repository.export()
        await self._sources.rebase_install(installed)
        await self._repository.mark_source_digest(installed.digest)
        return installed.digest

    async def rebase_after_deploy(self) -> dict[str, object]:
        """Synchronize committed configuration without applying editable drafts."""

        async def operation() -> dict[str, object]:
            revision = await self._rebase_installed_bundle()
            return {"revision": revision, "changed": False, "repairs": []}

        return await self._uow.execute(operation)

    async def load_on_start(self, *, upgrade: bool = False) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            if upgrade:
                await self._rebase_installed_bundle()
            return await self._apply_files(SYSTEM_USER_ID, rebuild=upgrade)

        return await self._uow.execute(operation)

    async def _apply_files(self, actor_id: UUID, *, rebuild: bool) -> dict[str, object]:
        current = await self._repository.export()
        candidate, repairs = await self._sources.read(current)
        if actor_id != SYSTEM_USER_ID:
            await authorize_payload(
                self._authorization,
                actor_id,
                current.payload(),
                candidate.payload(),
                redacted=False,
            )
        # A manual reload validates storage even when the file contents are unchanged.
        plan = await self._repository.preview(candidate, frozenset(), manual=True)
        migration = plan.get("migrationObjects", [])
        removed_fields = {
            (owner.key, field.key)
            for owner in current.definitions
            for field in owner.fields
        } - {
            (owner.key, field.key)
            for owner in candidate.definitions
            for field in owner.fields
        }
        if not rebuild and (migration or removed_fields):
            names = (
                [str(key) for key in migration] if is_object_array(migration) else []
            )
            names.extend(f"{owner}.{key}" for owner, key in sorted(removed_fields))
            message = "Metadata requires a schema rebuild: " + ", ".join(names)
            raise SchemaRebuildRequiredError(message)
        if candidate.digest != current.digest:
            await self._sources.prepare(current, candidate, manual=True)
            self._repository.finalize_files_after_commit(self._sources, candidate)
            await self._repository.activate(
                candidate,
                current.digest,
                actor_id,
                frozenset(),
                manual=True,
                allow_migration=bool(migration),
            )
        return {
            "revision": candidate.digest,
            "changed": candidate.digest != current.digest,
            "repairs": list(repairs),
        }

    async def preview(
        self,
        actor_id: UUID,
        payload: object,
        *,
        confirmed_field_ids: frozenset[UUID] = frozenset(),
        added_fields: frozenset[tuple[str, str]] = frozenset(),
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorize(actor_id, mutation=True)
            current = await self._repository.export()
            authorized = await authorize_payload(
                self._authorization, actor_id, current.payload(), payload, redacted=True
            )
            bundle, _edits = prepare_candidate_bundle(
                authorized,
                current,
                added_fields=added_fields,
                catalogue=self._catalogue,
            )
            plan, _, _ = await self._preview_publication(
                current, bundle, confirmed_field_ids
            )
            return {
                "baseRevision": current.digest,
                "sourceDigest": bundle.digest,
                "plan": plan,
                "applied": False,
            }

        return await self._uow.execute(operation)

    async def _preview_publication(
        self,
        current: ConfigurationBundle,
        bundle: ConfigurationBundle,
        confirmed_field_ids: frozenset[UUID],
    ) -> tuple[dict[str, object], ConfigurationBundle, frozenset[UUID]]:
        try:
            pruned, empty_fields = await prune_unused_schedules(
                self._repository, current, bundle
            )
            if pruned is not bundle:
                plan = await self._repository.preview(
                    pruned, confirmed_field_ids, empty_schedule_fields=empty_fields
                )
                return plan, pruned, empty_fields
        except ConfigurationInvalidError, DefinitionError:
            # A configured dependency still uses the fields. Retire their
            # presentation while keeping the data and references intact.
            pass
        return (
            await self._repository.preview(bundle, confirmed_field_ids),
            bundle,
            frozenset(),
        )

    async def publish(  # noqa: PLR0913 - revision fences and scoped field creation
        self,
        actor_id: UUID,
        payload: object,
        *,
        expected_revision: str,
        expected_source_digest: str,
        confirmed_field_ids: frozenset[UUID] = frozenset(),
        added_fields: frozenset[tuple[str, str]] = frozenset(),
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorize(actor_id, mutation=True)
            current = await self._repository.export()
            if current.digest != expected_revision:
                raise ConfigurationConflictError
            authorized = await authorize_payload(
                self._authorization, actor_id, current.payload(), payload, redacted=True
            )
            bundle, _edits = prepare_candidate_bundle(
                authorized,
                current,
                added_fields=added_fields,
                catalogue=self._catalogue,
            )
            if bundle.digest != expected_source_digest:
                raise ConfigurationConflictError
            _, effective, empty_fields = await self._preview_publication(
                current, bundle, confirmed_field_ids
            )
            await self._sources.prepare(current, effective)
            self._repository.finalize_files_after_commit(self._sources, effective)
            result = await self._repository.activate(
                effective,
                expected_revision,
                actor_id,
                confirmed_field_ids,
                empty_schedule_fields=empty_fields,
            )
            if effective is not bundle or schedule_candidate(payload) is not payload:
                result["bundle"] = await visible_payload(
                    self._authorization, actor_id, effective.payload()
                )
            return result

        return await self._uow.execute(operation)

    async def lifecycle(
        self, actor_id: UUID, command: LifecycleCommand
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorize(actor_id, mutation=True)
            current = await self._repository.export()
            if current.digest != command.expected_revision:
                raise ConfigurationConflictError
            self._catalogue.require_lifecycle(
                current.definitions,
                command.object_key,
                command.kind,
                command.key,
                operation=command.operation,
            )
            bundle = lifecycle_bundle(current, command)
            _protect_managed(current, bundle)
            destructive = command.operation == "hard"
            await self._repository.preview(bundle, frozenset(), destructive=destructive)
            await self._sources.prepare(current, bundle)
            self._repository.finalize_files_after_commit(self._sources, bundle)
            result = await self._repository.activate(
                bundle, current.digest, actor_id, frozenset(), destructive=destructive
            )
            return result | {
                "bundle": await visible_payload(
                    self._authorization, actor_id, bundle.payload()
                )
            }

        return await self._uow.execute(operation)
