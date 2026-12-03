"""Enforce CRM column capacity and count assigned records in physical-person WiP."""

from collections.abc import Mapping
from uuid import UUID

from sqlalchemy import func, select, tuple_

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.orm.board_wip import BoardPlacement, check_board_limits
from mp_crm.orm.pipelines import configuration
from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.pipelines.models import (
    Pipeline,
    PipelineConfiguration,
    Stage,
    stored_configuration,
)
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.storage import identity_table


def selected_stage(
    config: PipelineConfiguration, values: Mapping[str, object]
) -> Stage | None:
    for pipeline in config.pipelines:
        if str(pipeline.id) == values.get(config.pipeline_field):
            return next(
                (
                    s
                    for s in pipeline.stages
                    if s.key == values.get(config.status_field)
                ),
                None,
            )
    return None


async def crm_wip_candidate(
    store: ResourceStore,
    row: RecordResult,
    values: Mapping[str, object],
    *,
    creating: bool,
    reassigned: bool,
) -> set[UUID]:
    session = store.records.session
    raw = await session.scalar(
        select(configuration.c.definition).where(
            configuration.c.object_key == row.object_key
        )
    )
    if not raw:
        return set()
    config = stored_configuration(raw)
    stage = selected_stage(config, values)
    if stage is None:
        return set()
    return await crm_stage_capacity(
        store,
        row.object_key,
        row.id,
        {} if creating else row.values,
        config,
        config.selected(values[config.pipeline_field]),
        stage,
        reassigned=reassigned,
    )


async def crm_stage_capacity(  # noqa: PLR0913 - pipeline fields, target stage and previous placement
    store: ResourceStore,
    object_key: str,
    record_id: UUID,
    previous: Mapping[str, object],
    config: PipelineConfiguration,
    pipeline: Pipeline,
    stage: Stage,
    *,
    reassigned: bool = False,
    lock: bool = True,
    draft: Mapping[str, object] | None = None,
) -> set[UUID]:
    session = store.records.session
    graph = await store.graph()
    definition = graph.definition(object_key)
    tables = store.tables()
    owner = (
        graph.endpoint(definition.key, definition.owner_field)
        if definition.owner_field
        else None
    )
    edge = (
        tables.relation(owner)
        if owner and owner.spec.target == "User" and owner.source.key == definition.key
        else None
    )
    per_owner = stage.wip_limit_per_performer or pipeline.wip_limit_per_performer
    user = (
        (
            await session.scalar(
                select(edge.c.target_id).where(edge.c.source_id == record_id)
            )
        )
        if (per_owner or stage.counts_toward_wip) and edge is not None
        else None
    )
    if draft is not None and definition.owner_field and definition.owner_field in draft:
        value = draft[definition.owner_field]
        if is_string_object(value):
            value = value.get("recordId")
        try:
            candidate = UUID(str(value)) if value else None
            reassigned = reassigned or user != candidate
            user = candidate
        except ValueError:
            return set()
    await check_board_limits(
        session,
        record_id,
        tables.record(definition),
        edge,
        BoardPlacement(
            pipeline.id,
            stage.key,
            config.pipeline_field,
            config.status_field,
            frozenset(s.key for s in pipeline.stages if s.counts_toward_board_wip),
            previous.get(config.pipeline_field),
            previous.get(config.status_field),
        ),
        pipeline,
        stage,
        assigned=user,
        reassigned=reassigned,
        lock=lock,
    )
    if not stage.counts_toward_wip or user is None:
        return set()
    relations = {(r.source.key, r.spec.key) for r in graph.all()}
    if (
        not {
            ("User", "contact"),
            ("Performer", "contact"),
            ("Task", "requestedPerformers"),
        }
        <= relations
    ):
        return set()
    mapping = tables.relation(graph.get("User", "contact"))
    return set(
        await session.scalars(
            select(mapping.c.target_id).where(mapping.c.source_id == user)
        )
    )


async def crm_occupancy(store: ResourceStore, person: UUID, exclude: UUID) -> int:
    session = store.records.session
    graph = await store.graph()
    tables = store.tables()
    mapping = tables.relation(graph.get("User", "contact"))
    owners = {
        r.source.key: r
        for r in graph.all()
        if r.spec.target == "User"
        and r.spec.source_field == r.source.owner_field
        and r.source.key != "Task"
    }
    occupied = 0
    for key, raw in await session.execute(
        select(configuration.c.object_key, configuration.c.definition).where(
            configuration.c.object_key.in_(owners)
        )
    ):
        config = stored_configuration(raw)
        stages = [
            (str(p.id), s.key)
            for p in config.pipelines
            for s in p.stages
            if s.counts_toward_wip
        ]
        if not stages:
            continue
        owner = owners[key]
        data = tables.record(owner.source)
        edge = tables.relation(owner)
        count = await session.scalar(
            select(func.count())
            .select_from(
                data.join(identity_table, identity_table.c.id == data.c.record_id)
                .join(edge, edge.c.source_id == data.c.record_id)
                .join(mapping, mapping.c.source_id == edge.c.target_id)
            )
            .where(
                identity_table.c.deleted_at.is_(None),
                data.c.record_id != exclude,
                mapping.c.target_id == person,
                tuple_(data.c[config.pipeline_field], data.c[config.status_field]).in_(
                    stages
                ),
            )
        )
        occupied += count or 0
    return occupied


def entered_pipeline_stage(
    definition: ObjectDefinition,
    before: RecordResult | None,
    values: Mapping[str, object],
) -> bool:
    return any(
        field.config.get("pipelineRole") == "status"
        and field.key in values
        and (before is None or values[field.key] != before.values.get(field.key))
        for field in definition.fields
    )
