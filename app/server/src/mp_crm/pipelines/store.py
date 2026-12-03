"""SQLAlchemy adapter for configuration and append-only transition history."""

import json
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import datetime
from uuid import UUID

from sqlalchemy import String, cast, func, literal, null, select
from sqlalchemy.dialects.postgresql import insert

from mp_crm.orm import SqlAlchemyUnitOfWork
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.pipelines import configuration, history
from mp_crm.orm.transaction_info import set_transaction_info
from mp_crm.pipelines.models import (
    Pipeline,
    PipelineConfiguration,
    SetEffect,
    stored_configuration,
)
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.schema_lock import RECORD_SCHEMA_LOCK
from mp_crm.records.storage import record_table

_MAX_CONFIGURATION_TEMPLATES = 64
_MAX_CONFIGURATION_CHARACTERS = 65_536
_TRANSACTION_CONFIGURATION = "mp_crm_pipeline_configuration_sources"


@dataclass(slots=True)
class _ConfigurationSources:
    values: dict[str, tuple[int, str | None]] = field(
        default_factory=dict[str, tuple[int, str | None]]
    )


def _mutable_values(config: PipelineConfiguration) -> bool:
    return any(
        item.conditions is not None
        or any(
            isinstance(effect, SetEffect) and isinstance(effect.value, (list, dict))
            for effect in item.effects
        )
        for pipeline in config.pipelines
        for item in (*pipeline.stages, *pipeline.transitions)
    )


class PipelineStore:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self.uow = uow
        self._templates: OrderedDict[str, tuple[PipelineConfiguration, bool]] = (
            OrderedDict()
        )

    def _configuration(self, source: str) -> PipelineConfiguration:
        cached = self._templates.get(source)
        if cached is not None:
            self._templates.move_to_end(source)
            template, mutable = cached
            return template.model_copy(deep=True) if mutable else template
        raw: object = json.loads(source)
        parsed = stored_configuration(raw)
        # Older sources may need read upgrades or generate missing identities.
        # Retain only exact canonical inputs, whose validation is deterministic.
        if len(source) <= _MAX_CONFIGURATION_CHARACTERS and raw == parsed.model_dump(
            mode="json", by_alias=True
        ):
            mutable = _mutable_values(parsed)
            self._templates[source] = (
                parsed.model_copy(deep=True) if mutable else parsed,
                mutable,
            )
            while len(self._templates) > _MAX_CONFIGURATION_TEMPLATES:
                self._templates.popitem(last=False)
        return parsed

    async def get(self, key: str) -> tuple[int, PipelineConfiguration]:
        sources = self.uow.session.info.get(_TRANSACTION_CONFIGURATION)
        if not isinstance(sources, _ConfigurationSources):
            sources = _ConfigurationSources()
            set_transaction_info(self.uow.session, _TRANSACTION_CONFIGURATION, sources)
        if key in sources.values:
            revision, source = sources.values[key]
            return revision, (
                PipelineConfiguration()
                if source is None
                else self._configuration(source)
            )
        row = (
            (
                await self.uow.session.execute(
                    select(
                        configuration.c.revision,
                        cast(configuration.c.definition, String).label("definition"),
                    ).where(configuration.c.object_key == key)
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            sources.values[key] = (0, None)
            return 0, PipelineConfiguration()
        sources.values[key] = (int(row["revision"]), str(row["definition"]))
        return row["revision"], self._configuration(str(row["definition"]))

    async def all(self) -> tuple[tuple[str, int, PipelineConfiguration], ...]:
        rows = (
            await self.uow.session.execute(
                select(
                    configuration.c.object_key,
                    configuration.c.revision,
                    cast(configuration.c.definition, String).label("definition"),
                ).order_by(configuration.c.object_key)
            )
        ).mappings()
        return tuple(
            (str(row["object_key"]), int(row["revision"]), config)
            for row in rows
            if (config := self._configuration(str(row["definition"]))).pipelines
        )

    async def lock(self) -> None:
        # Shared order: calculation fence, schema fence, then configuration row.
        await lock_calculations(self.uow.session)
        await self.uow.session.execute(
            select(func.pg_advisory_xact_lock(RECORD_SCHEMA_LOCK))
        )

    async def reopen_targets(
        self,
        key: str,
        record: RecordResult,
        pipeline: Pipeline,
        config: PipelineConfiguration,
    ) -> tuple[UUID, ...]:
        stage = pipeline.stage(str(record.values.get(config.status_field)))
        if stage.role not in {"success", "failure"}:
            return ()
        previous = await self.uow.session.scalar(
            select(history.c.from_stage_id)
            .where(
                history.c.object_key == key,
                history.c.record_id == record.id,
                history.c.pipeline_id == pipeline.id,
                history.c.to_stage_id == stage.id,
                history.c.entered_at == record.values.get(config.entered_at_field),
            )
            .order_by(history.c.entered_at.desc(), history.c.id.desc())
            .limit(1)
        )
        return tuple(
            dict.fromkeys(
                (
                    pipeline.start.id,
                    *(
                        (previous,)
                        if isinstance(previous, UUID)
                        and previous
                        in {
                            item.id
                            for item in pipeline.stages
                            if item.role in {"start", "normal"}
                        }
                        and previous != stage.id
                        else ()
                    ),
                )
            )
        )

    async def save(
        self, key: str, revision: int, config: PipelineConfiguration
    ) -> None:
        sources = self.uow.session.info.get(_TRANSACTION_CONFIGURATION)
        if isinstance(sources, _ConfigurationSources):
            sources.values.pop(key, None)
        statement = insert(configuration).values(
            object_key=key,
            revision=revision,
            definition=config.model_dump(mode="json", by_alias=True),
        )
        await self.uow.session.execute(
            statement.on_conflict_do_update(
                index_elements=[configuration.c.object_key],
                set_={
                    "revision": revision,
                    "definition": statement.excluded.definition,
                },
            )
        )

    async def append(self, values: dict[str, object]) -> None:
        await self.uow.session.execute(history.insert().values(**values))

    async def last_source(
        self, record_id: UUID, board_id: UUID, stage_id: UUID
    ) -> UUID | None:
        return await self.uow.session.scalar(
            select(history.c.from_stage_id)
            .where(
                history.c.object_key == "Task",
                history.c.record_id == record_id,
                history.c.pipeline_id == board_id,
                history.c.to_stage_id == stage_id,
            )
            .order_by(history.c.entered_at.desc(), history.c.id.desc())
            .limit(1)
        )

    async def last_entry(
        self, key: str, record_id: UUID, pipeline_id: UUID, stage_id: UUID
    ) -> datetime | None:
        return await self.uow.session.scalar(
            select(func.max(history.c.entered_at)).where(
                history.c.object_key == key,
                history.c.record_id == record_id,
                history.c.pipeline_id == pipeline_id,
                history.c.to_stage_id == stage_id,
            )
        )

    async def history(self, key: str, record_id: UUID) -> list[dict[str, object]]:
        rows = (
            (
                await self.uow.session.execute(
                    select(history)
                    .where(
                        history.c.object_key == key, history.c.record_id == record_id
                    )
                    .order_by(history.c.entered_at.desc(), history.c.id)
                    .limit(1000)
                )
            )
            .mappings()
            .all()
        )
        return [
            {
                "id": str(row["id"]),
                "pipelineId": str(row["pipeline_id"]),
                "fromStageId": str(row["from_stage_id"])
                if row["from_stage_id"]
                else None,
                "toStageId": str(row["to_stage_id"]),
                "transitionId": str(row["transition_id"])
                if row["transition_id"]
                else None,
                "enteredAt": row["entered_at"].isoformat(),
                "durationSeconds": row["duration_seconds"],
                "actorId": str(row["actor_id"]) if row["actor_id"] else None,
                "actorName": None,
                "source": row["source"],
            }
            for row in rows
        ]

    async def initialize_existing(
        self, definition: ObjectDefinition, config: PipelineConfiguration, actor: UUID
    ) -> None:
        table = record_table(definition)
        for pipeline in config.pipelines:
            for stage in pipeline.stages:
                statement = select(
                    func.gen_random_uuid(),
                    literal(definition.key),
                    table.c.record_id,
                    literal(pipeline.id),
                    null(),
                    literal(stage.id),
                    null(),
                    table.c[config.entered_at_field],
                    literal(0),
                    literal(actor),
                    literal("activation"),
                ).where(
                    table.c[config.pipeline_field] == str(pipeline.id),
                    table.c[config.status_field] == stage.key,
                )
                await self.uow.session.execute(
                    history.insert().from_select(
                        [
                            "id",
                            "object_key",
                            "record_id",
                            "pipeline_id",
                            "from_stage_id",
                            "to_stage_id",
                            "transition_id",
                            "entered_at",
                            "duration_seconds",
                            "actor_id",
                            "source",
                        ],
                        statement,
                    )
                )

    async def used(self, key: str) -> set[tuple[UUID, UUID]]:
        rows = (
            await self.uow.session.execute(
                select(history.c.pipeline_id, history.c.to_stage_id)
                .where(history.c.object_key == key)
                .distinct()
            )
        ).all()
        return {(row[0], row[1]) for row in rows}

    async def first_entered(self, key: str, record_id: UUID) -> datetime | None:
        return await self.uow.session.scalar(
            select(func.min(history.c.entered_at)).where(
                history.c.object_key == key, history.c.record_id == record_id
            )
        )
