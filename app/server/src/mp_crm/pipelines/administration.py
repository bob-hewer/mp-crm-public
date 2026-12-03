"""Authorized pipeline settings and record stage queries."""

from collections.abc import Callable
from datetime import datetime
from functools import partial
from typing import cast
from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_authors import participant_labels
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.i_source_archive import ISourceArchive
from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.orm.configuration.translation_text import common_translations
from mp_crm.pipelines.access import public_graph, readable
from mp_crm.pipelines.catalog import managed_catalog
from mp_crm.pipelines.metadata import (
    default_pipeline,
    include_kanban_column,
    project_configuration,
    project_definition,
)
from mp_crm.pipelines.models import (
    PIPELINE_ACTION_LABELS,
    ColumnPosition,
    Pipeline,
    PipelineConfiguration,
)
from mp_crm.pipelines.runtime import elapsed
from mp_crm.pipelines.store import PipelineStore
from mp_crm.pipelines.validation import merge_configuration, validate_configuration
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry


class PipelineAdministration:
    def __init__(  # noqa: PLR0913 - explicit publication, policy and query dependencies
        self,
        uow: IUnitOfWork,
        store: PipelineStore,
        authorization: RecordAuthorization,
        administration: AdministrativeAuthorization,
        registry: Registry,
        configuration: IConfigurationRepository,
        scope: RecordScope,
        workflows: IWorkflowExecutionRepository,
        changes: IChangeRecorder,
        reader: RecordReader,
        sources: ISourceArchive,
        preferences: IPreferenceRepository,
    ) -> None:
        self.uow, self.store, self.authorization, self.administration = (
            uow,
            store,
            authorization,
            administration,
        )
        self.registry, self.configuration, self.scope, self.workflows, self.changes = (
            registry,
            configuration,
            scope,
            workflows,
            changes,
        )
        self.reader = reader
        self.sources = sources
        self.preferences = preferences

    async def _caption(self, actor: UUID) -> Callable[[str], str]:
        locale = str((await self.preferences.get(actor)).values["language"])
        wording = await common_translations(self.store.uow.session, locale)
        return partial(ui_message, locale, overrides=wording)

    async def settings(self, actor: UUID, key: str) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self.administration.require(actor, "settings", "update")
            revision, config = await self.store.get(key)
            return {
                "revision": revision,
                **config.model_dump(mode="json", by_alias=True),
            }

        return await self.uow.execute(operation)

    async def get(self, actor: UUID, key: str) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self.authorization.resolve(actor, key)
            decision.require("read")
            revision, config = await self.store.get(key)
            if config.pipelines and not decision.field_readable(config.status_field):
                raise AccessDeniedError
            if decision.administrator:
                return {
                    "revision": revision,
                    **config.model_dump(mode="json", by_alias=True),
                }
            pipelines = [
                public_graph(pipeline, decision).model_dump(mode="json", by_alias=True)
                for pipeline in config.pipelines
            ]
            return {
                "revision": revision,
                **config.model_dump(mode="json", by_alias=True, exclude={"pipelines"}),
                "pipelines": pipelines,
            }

        return await self.uow.execute(operation, read=True)

    async def activate(
        self, actor: UUID, key: str, status_field: str | None
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self.administration.require(actor, "settings", "update")
            await self.store.lock()
            revision, current = await self.store.get(key)
            if current.pipelines:
                return {
                    "revision": revision,
                    **current.model_dump(mode="json", by_alias=True),
                }
            definition = await self.registry.get(self.store.uow.session, key)
            field = status_field or "status"
            config = PipelineConfiguration(
                statusField=field,
                pipelines=(
                    default_pipeline(definition, field, await self._caption(actor)),
                ),
            )
            return await self._save(actor, key, config)

        return await self.uow.execute(operation)

    async def put(  # noqa: PLR0913 - revision and optional placement share one atomic save
        self,
        actor: UUID,
        key: str,
        config: PipelineConfiguration,
        expected: int,
        *,
        show_column: str | None = None,
        column_position: ColumnPosition | None = None,
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self.administration.require(actor, "settings", "update")
            await self.store.lock()
            revision, current = await self.store.get(key)
            if revision != expected:
                fail_conflict("Pipeline settings changed; reload before saving")
            candidate = await self._apply_action_defaults(actor, current, config)
            if current.pipelines:
                config_value = merge_configuration(
                    current, candidate, await self.store.used(key)
                )
            else:
                config_value = candidate
            return await self._save(
                actor,
                key,
                config_value,
                show_column=show_column,
                column_position=column_position,
            )

        return await self.uow.execute(operation)

    async def _apply_action_defaults(
        self, actor: UUID, current: PipelineConfiguration, config: PipelineConfiguration
    ) -> PipelineConfiguration:
        previous = {model.id: model for model in current.pipelines}
        caption: Callable[[str], str] | None = None
        models: list[Pipeline] = []
        for model in config.pipelines:
            missing = PIPELINE_ACTION_LABELS.keys() - model.model_fields_set
            if not missing:
                models.append(model)
                continue
            if existing := previous.get(model.id):
                labels = existing.model_dump(include=missing)
            else:
                if caption is None:
                    caption = await self._caption(actor)
                labels = {
                    field: caption(PIPELINE_ACTION_LABELS[field]) for field in missing
                }
            models.append(Pipeline.model_validate(model.model_dump() | labels))
        return config.model_copy(update={"pipelines": tuple(models)})

    async def _save(
        self,
        actor: UUID,
        key: str,
        config: PipelineConfiguration,
        *,
        show_column: str | None = None,
        column_position: ColumnPosition | None = None,
    ) -> dict[str, object]:
        if not config.pipelines:
            fail_value("At least one pipeline is required")
        definition = await self.registry.get(self.store.uow.session, key)
        current = await self.configuration.export()
        catalog = managed_catalog(definition, config, current.catalogs)
        catalogs = (
            *(item for item in current.catalogs if item.id != catalog.id),
            catalog,
        )
        raw = project_definition(definition, config)
        if column_position is not None and show_column is None:
            fail_value("A column position requires a column to insert")
        if show_column is not None:
            include_kanban_column(raw, config, show_column, column_position)
        fields = cast("dict[str, dict[str, object]]", raw["fields"])
        status_config = cast("dict[str, object]", fields[config.status_field]["config"])
        status_config.pop("options", None)
        status_config["optionSource"] = {
            "kind": "catalog",
            "catalogId": str(catalog.id),
        }
        candidate = parse_definition(raw, option_catalogs=catalogs)
        await validate_configuration(
            config,
            candidate,
            self.workflows,
            definitions=tuple(
                candidate if item.key == key else item for item in current.definitions
            ),
        )
        bundle = project_configuration(
            current, candidate, config, option_catalogs=catalogs
        )
        owner = {
            "kind": "pipeline",
            "objectKey": key,
            "statusField": config.status_field,
        }
        await self.configuration.preview(bundle, frozenset(), managed_owner=owner)
        await self.sources.prepare(current, bundle)
        self.configuration.finalize_files_after_commit(self.sources, bundle)
        await self.configuration.activate(
            bundle,
            current.digest,
            actor,
            frozenset(),
            managed_owner=owner,
        )
        actual_revision, _ = await self.store.get(key)
        self.changes.action(
            "pipeline.configure",
            key,
            None,
            {
                "revision": actual_revision,
                "pipelineIds": [str(item.id) for item in config.pipelines],
            },
        )
        return {
            "revision": actual_revision,
            **config.model_dump(mode="json", by_alias=True),
        }

    async def record(self, actor: UUID, key: str, record_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self.authorization.resolve(actor, key)
            record = await self.scope.require(decision, record_id, "read")
            _, config = await self.store.get(key)
            if not config.pipelines or not decision.field_readable(config.status_field):
                raise AccessDeniedError
            pipeline = config.selected(record.values.get(config.pipeline_field))
            stage = pipeline.stage(str(record.values.get(config.status_field)))
            entered = record.values.get(config.entered_at_field)
            history_rows = await self.store.history(key, record_id)
            names = await self._actor_names(decision, history_rows)
            for entry in history_rows:
                entry["actorName"] = names.get(str(entry["actorId"]))
            reopen = await self.store.reopen_targets(key, record, pipeline, config)
            return {
                "pipelineId": str(pipeline.id),
                "currentStageId": str(stage.id),
                "enteredAt": entered.isoformat()
                if isinstance(entered, datetime)
                else None,
                "durationSeconds": elapsed(config, record.values),
                "reopenStageIds": [
                    str(identity)
                    for identity in reopen
                    if readable(stage.exit_requirements, decision)
                    and readable(
                        next(item for item in pipeline.stages if item.id == identity),
                        decision,
                    )
                ],
                "transitions": [
                    item.model_copy(
                        update={"workflow_ids": (), "effects": ()}
                    ).model_dump(mode="json", by_alias=True)
                    for item in pipeline.transitions
                    if item.active
                    and item.from_stage_id == stage.id
                    and readable(stage.exit_requirements, decision)
                    and readable(item, decision)
                    and readable(
                        next(
                            target
                            for target in pipeline.stages
                            if target.id == item.to_stage_id
                        ),
                        decision,
                    )
                ],
                "history": history_rows,
            }

        return await self.uow.execute(operation, read=True)

    async def _actor_names(
        self, decision: RecordDecision, rows: list[dict[str, object]]
    ) -> dict[str, str]:
        identities = tuple(
            sorted(
                {
                    UUID(str(row["actorId"]))
                    for row in rows
                    if row["actorId"] is not None
                }
            )
        )
        labels = await participant_labels(
            self.authorization, self.reader, decision, identities
        )
        return {
            str(identity): str(value["label"]) for identity, value in labels.items()
        }
