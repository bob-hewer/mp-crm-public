"""Authenticated generic record transport; never injects an unguarded record service."""

from typing import Annotated, Literal
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Header, Query, Request
from fastapi.exceptions import RequestValidationError
from pydantic import Field, ValidationError

from mp_crm.api.access_schemas import (
    CountResponse,
    CreateRecordRequest,
    CustomOptionRequest,
    DeleteRecordsRequest,
    ExplicitRelationHydrationRequest,
    FilterRequest,
    GeneratedDraftRequest,
    LabelsRequest,
    PageResponse,
    PreviewRequest,
    QueryRequest,
    TableQueryRequest,
    TaskDistributionRequest,
    TaskListLocationsRequest,
    TaskListMoveRequest,
    TaskListReorderRequest,
    TaskRepeatRequest,
    TaskRepeatResponse,
    UpdateRecordsRequest,
    UpdateValuesRequest,
    VersionRequest,
)
from mp_crm.api.auth_schemas import HydratedRecordResponse, RecordResponse
from mp_crm.api.integrity_errors import record_write_diagnostics
from mp_crm.api.record_services import RecordHttpServices
from mp_crm.api.trash_schemas import (
    EmptyTrashRequest,
    TrashPageResponse,
    TrashPurgeResponse,
    TrashRecordResponse,
)
from mp_crm.core.access.record_changes import AuthorizedRecordChanges
from mp_crm.core.access.record_preview import AuthorizedRecordPreview
from mp_crm.core.access.record_requests import (
    RecordBatchPatch,
    RecordCreate,
    RecordPatch,
    RecordVersionChange,
)
from mp_crm.core.access.task_assignment_views import TaskAssignmentViews
from mp_crm.core.access.task_distribution import Distribution, TaskDistribution
from mp_crm.core.access.task_list_moves import TaskListMove, TaskListMoves
from mp_crm.core.access.task_list_ordering import TaskListOrdering, TaskListReorder
from mp_crm.core.access.task_repeat_settings import (
    TaskRepeatChange,
    TaskRepeatSettings,
    TaskRepeatSettingsState,
)
from mp_crm.core.access.task_schedules import TaskScheduleChange, TaskSchedules
from mp_crm.core.configuration.custom_options import CustomOptionCommands
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.records.booking_schedule import BookingChoice
from mp_crm.relations.models import RecordReference

router = APIRouter(
    prefix="/api/records", tags=["Authorized records"], route_class=DishkaRoute
)


def _repeat_response(state: TaskRepeatSettingsState) -> TaskRepeatResponse:
    occurrence = state.occurrence
    return TaskRepeatResponse(
        token=occurrence.token if occurrence else None,
        rule=occurrence.rule if occurrence else None,
        canConfigure=state.can_configure,
    )


class TaskScheduleRequest(UpdateValuesRequest):
    booking_choices: dict[Annotated[UUID, Field(strict=False)], BookingChoice] = Field(
        default_factory=dict[UUID, BookingChoice],
        alias="bookingChoices",
        max_length=100,
    )
    confirm_parent_deadlines: list[Annotated[UUID, Field(strict=False)]] = Field(
        default_factory=list[UUID], alias="confirmParentDeadlines", max_length=100
    )
    confirm_milestones: list[Annotated[UUID, Field(strict=False)]] = Field(
        default_factory=list[UUID], alias="confirmMilestones"
    )
    choice: Literal["shorten", "move"] | None = None
    expected_versions: dict[str, int] = Field(
        default_factory=dict, alias="expectedVersions"
    )


@router.post("/Task/{record_id}/schedule/{operation}")
async def task_schedule(  # noqa: PLR0913 - path, request and injected services
    record_id: UUID,
    operation: Literal["preview", "apply"],
    payload: TaskScheduleRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    scheduling: FromDishka[TaskSchedules],
) -> dict[str, object]:
    change = TaskScheduleChange(
        record_id,
        RecordPatch(
            payload.expected_version,
            payload.model_revision,
            dict(payload.values),
            payload.time_zone,
            payload.title_locale,
            frozenset(payload.confirm_milestones),
        ),
        payload.choice,
        payload.expected_versions,
        payload.booking_choices,
        frozenset(payload.confirm_parent_deadlines),
    )
    return await services.boundary.execute(
        request,
        lambda actor: scheduling.schedule(actor, change, apply=operation == "apply"),
        record_objects=frozenset(
            {"Task", "Booking", "Occupancy", "PlanningResource", "Performer"}
        ),
        mutation=True,
        read=operation == "preview",
    )


@router.get("/Task/{record_id}/repeat")
async def task_repeat_settings(
    record_id: UUID,
    request: Request,
    services: FromDishka[RecordHttpServices],
    settings: FromDishka[TaskRepeatSettings],
) -> TaskRepeatResponse:
    return _repeat_response(
        await services.boundary.execute(
            request,
            lambda actor: settings.get(actor, record_id),
            record_objects=frozenset({"Task"}),
            read=True,
        )
    )


@router.put("/Task/{record_id}/repeat")
async def configure_task_repeat(
    record_id: UUID,
    payload: TaskRepeatRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    settings: FromDishka[TaskRepeatSettings],
) -> TaskRepeatResponse:
    return _repeat_response(
        await services.boundary.execute(
            request,
            lambda actor: settings.configure(
                actor,
                TaskRepeatChange(
                    record_id,
                    payload.expected_version,
                    payload.model_revision,
                    payload.token,
                    payload.rule,
                ),
            ),
            record_objects=frozenset({"Task"}),
            mutation=True,
        )
    )


@router.post("/Task/list-locations")
async def task_list_locations(
    payload: TaskListLocationsRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    moves: FromDishka[TaskListMoves],
) -> dict[UUID, dict[str, object]]:
    return await services.boundary.execute(
        request,
        lambda actor: moves.locations(actor, tuple(payload.ids)),
        record_objects=frozenset({"Task"}),
        mutation=True,
        read=True,
    )


@router.get("/Task/{record_id}/list-location")
async def task_list_location(
    record_id: UUID,
    request: Request,
    services: FromDishka[RecordHttpServices],
    moves: FromDishka[TaskListMoves],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: moves.location(actor, record_id),
        record_objects=frozenset({"Task"}),
        read=True,
    )


@router.get("/Task/{record_id}/list-template")
async def task_list_template(
    record_id: UUID,
    request: Request,
    services: FromDishka[RecordHttpServices],
    moves: FromDishka[TaskListMoves],
    layouts: FromDishka[LayoutQueries],
) -> dict[str, object]:
    async def read(actor: UUID) -> dict[str, object]:
        location = await moves.location(actor, record_id)
        if location.get("listId"):
            scope = f"list:{location['listId']}"
        elif location.get("crmObject"):
            scope = f"crm:{location['crmObject']}"
        elif location.get("kind") == "inbox":
            scope = "inbox"
        else:
            return location
        layout = await layouts.get(actor, "Task", "detail", scope)
        return {**location, "templateKey": scope, "layout": layout}

    return await services.boundary.execute(
        request,
        read,
        record_objects=frozenset({"Task"}),
        read=True,
    )


@router.post("/Task/{record_id}/distribute")
async def distribute_task(
    record_id: UUID,
    payload: TaskDistributionRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    distribution: FromDishka[TaskDistribution],
) -> dict[str, object]:
    result = await services.boundary.execute(
        request,
        lambda actor: distribution.distribute(
            actor,
            record_id,
            Distribution(
                payload.list_id,
                payload.board_id,
                payload.stage_id,
                payload.type_id,
                payload.assignee_id,
                payload.expected_version,
                payload.model_revision,
                payload.time_zone,
                dict(payload.inputs),
                release_future_reservations=payload.release_future_reservations,
                reservation=payload.reservation,
                placement=payload.placement.command() if payload.placement else None,
            ),
        ),
        record_objects=frozenset({"Task", "TaskList"}),
        mutation=True,
    )
    return {
        **({"bookingRequired": True} if result.booking_required else {}),
        "typeChoices": result.type_choices,
        "record": RecordResponse.from_record(result.record)
        if result.record is not None
        else None,
    }


@router.post("/Task/{record_id}/move-list")
async def move_task_to_list(
    record_id: UUID,
    payload: TaskListMoveRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    moves: FromDishka[TaskListMoves],
) -> dict[str, object]:
    result = await services.boundary.execute(
        request,
        lambda actor: moves.move(
            actor,
            TaskListMove(
                record_id,
                payload.source_list_id,
                payload.target_list_id,
                payload.expected_version,
                payload.model_revision,
                payload.confirmed,
                payload.time_zone,
                payload.crm_object,
                payload.crm_record,
                payload.link_only,
                payload.parent_id,
                payload.detach_record,
            ),
        ),
        record_objects=frozenset({"Task", "TaskList"}),
        mutation=True,
    )
    return {
        "confirmationRequired": result.confirmation_required,
        "contextRequired": result.context_required,
        "record": RecordResponse.from_record(result.record)
        if result.record is not None
        else None,
    }


@router.post("/Task/{record_id}/assignment-seen")
async def acknowledge_task_assignment(
    record_id: UUID,
    payload: VersionRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    views: FromDishka[TaskAssignmentViews],
) -> dict[str, bool]:
    return {
        "changed": await services.boundary.execute(
            request,
            lambda actor: views.seen(
                actor,
                record_id,
                RecordVersionChange(payload.expected_version, payload.model_revision),
            ),
            record_objects=frozenset({"Task"}),
            mutation=True,
        )
    }


@router.post("/Task/{record_id}/reorder-list")
async def reorder_task_in_list(
    record_id: UUID,
    payload: TaskListReorderRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    ordering: FromDishka[TaskListOrdering],
) -> dict[str, bool]:
    await services.boundary.execute(
        request,
        lambda actor: ordering.reorder(
            actor,
            TaskListReorder(
                record_id,
                payload.list_id,
                payload.expected_version,
                payload.model_revision,
                payload.anchor,
                payload.placement,
                payload.as_sibling,
            ),
        ),
        record_objects=frozenset({"Task", "TaskList"}),
        mutation=True,
    )
    return {"reordered": True}


@router.get("/{object_key}/creation-title-number")
async def creation_title_number(
    object_key: str,
    request: Request,
    services: FromDishka[RecordHttpServices],
    record_id: Annotated[UUID | None, Query(alias="recordId")] = None,
) -> dict[str, int]:
    number = await services.boundary.execute(
        request,
        lambda actor: services.queries.next_untitled_number(
            actor, object_key, record_id
        ),
        record_objects=frozenset({object_key}),
        read=True,
    )
    return {"number": number}


@router.get("/{object_key}/{record_id}/changes")
async def record_changes(  # noqa: PLR0913 - explicit HTTP/DI boundary
    object_key: str,
    record_id: UUID,
    since_version: int,
    request: Request,
    services: FromDishka[RecordHttpServices],
    changes: FromDishka[AuthorizedRecordChanges],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: changes.read(actor, object_key, record_id, since_version),
        record_objects=frozenset({object_key}),
        read=True,
    )


@router.get("/{object_key}/{record_id}/authors")
async def record_authors(
    object_key: str,
    record_id: UUID,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: services.queries.author_labels(actor, object_key, record_id),
        record_objects=frozenset({object_key}),
        read=True,
    )


@router.post("/{object_key}/generated-draft")
async def reserve_generated_draft(
    object_key: str,
    payload: GeneratedDraftRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: services.commands.reserve_generated_draft(
            actor, object_key, payload.record_id, payload.model_revision
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
    )


@router.delete("/{object_key}/generated-draft/{record_id}", status_code=204)
async def discard_generated_draft(
    object_key: str,
    record_id: UUID,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> None:
    await services.boundary.execute(
        request,
        lambda actor: services.commands.discard_generated_draft(
            actor, object_key, record_id
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
    )


@router.post("/{object_key}/preview")
async def preview_record(
    object_key: str,
    payload: PreviewRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    previews: FromDishka[AuthorizedRecordPreview],
) -> dict[str, object]:
    values = await services.boundary.execute(
        request,
        lambda actor: previews.execute(
            actor,
            object_key,
            payload.model_revision,
            dict(payload.values),
            payload.record_id,
            payload.expected_version,
            payload.time_zone,
            draft_record_id=payload.draft_record_id,
            related_drafts=tuple(draft.command() for draft in payload.related_drafts),
            parent_draft=payload.parent_draft.command()
            if payload.parent_draft
            else None,
        ),
        record_objects=frozenset(
            {object_key}
            | {draft.object_key for draft in payload.related_drafts}
            | ({payload.parent_draft.object_key} if payload.parent_draft else set())
        ),
        mutation=True,
        read=True,
    )
    return {"values": values}


@router.post("/{object_key}/query")
async def query_records(
    object_key: str,
    payload: QueryRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> PageResponse:
    page = await services.boundary.execute(
        request,
        lambda actor: services.queries.page(
            actor,
            object_key,
            payload.to_query(),
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
        read=True,
    )
    return PageResponse.from_page(page)


@router.post("/{object_key}/selection")
async def selection_snapshot(
    object_key: str,
    payload: TableQueryRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> tuple[tuple[UUID, int], ...]:
    return await services.boundary.execute(
        request,
        lambda actor: services.queries.selection_snapshot(
            actor, object_key, payload.to_query()
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
        read=True,
    )


@router.post("/{object_key}/count")
async def count_records(
    object_key: str,
    payload: FilterRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> CountResponse:
    count = await services.boundary.execute(
        request,
        lambda actor: services.queries.count(
            actor,
            object_key,
            payload.filters,
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
        read=True,
    )
    return CountResponse(count=count)


@router.post("/{object_key}/labels")
async def labels(
    object_key: str,
    payload: LabelsRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: services.queries.labels(
            actor,
            object_key,
            record_ids=None if payload.ids is None else tuple(payload.ids),
            search=payload.search,
            limit=payload.limit,
            offset=payload.offset,
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
        read=True,
    )


@router.post("/{object_key}/fields/{field_key}/options", status_code=201)
async def append_custom_option(  # noqa: PLR0913 - transport dependencies are explicit
    object_key: str,
    field_key: str,
    payload: CustomOptionRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    commands: FromDishka[CustomOptionCommands],
) -> dict[str, str]:
    return await services.boundary.execute(
        request,
        lambda actor: commands.append(
            actor,
            object_key,
            field_key,
            payload.model_revision,
            payload.label,
        ),
        mutation=True,
    )


@router.post("/{object_key}/trash/query")
async def query_trash(
    object_key: str,
    payload: QueryRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> TrashPageResponse:
    page = await services.boundary.execute(
        request,
        lambda actor: services.queries.page(
            actor, object_key, payload.to_query(), trash=True
        ),
        record_objects=frozenset({object_key}),
        read=True,
    )
    return TrashPageResponse.from_page(page)


@router.post("/{object_key}/trash/empty")
async def empty_trash(
    object_key: str,
    payload: EmptyTrashRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> TrashPurgeResponse:
    count = await services.boundary.execute(
        request,
        lambda actor: services.commands.purge_trash(
            actor, object_key, payload.model_revision
        ),
        record_objects=None if object_key == "Tag" else frozenset({object_key}),
        mutation=True,
    )
    return TrashPurgeResponse(purged=count)


@router.post("/{object_key}/trash/{record_id}/purge")
async def purge_trashed_record(
    object_key: str,
    record_id: UUID,
    payload: VersionRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> TrashPurgeResponse:
    count = await services.boundary.execute(
        request,
        lambda actor: services.commands.purge_trash(
            actor,
            object_key,
            payload.model_revision,
            target=(record_id, payload.expected_version),
        ),
        record_objects=None if object_key == "Tag" else frozenset({object_key}),
        mutation=True,
    )
    return TrashPurgeResponse(purged=count)


@router.get("/{object_key}/trash/{record_id}")
async def get_trashed_record(
    object_key: str,
    record_id: UUID,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> TrashRecordResponse:
    record = await services.boundary.execute(
        request,
        lambda actor: services.queries.get(actor, object_key, record_id, trash=True),
        record_objects=frozenset({object_key}),
        read=True,
    )
    return TrashRecordResponse.from_record(record)


@router.post("/{object_key}/update-many")
async def update_records(
    object_key: str,
    payload: UpdateRecordsRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> dict[str, int]:
    updated = await services.boundary.execute(
        request,
        lambda actor: services.commands.update_many(
            actor,
            object_key,
            RecordBatchPatch(
                tuple((item.id, item.expected_version) for item in payload.records),
                payload.model_revision,
                dict(payload.values),
                payload.time_zone,
                payload.title_locale,
                on_authorized=record_write_diagnostics(request, payload.values),
            ),
        ),
        record_objects=(
            frozenset({"Task", "TaskList"})
            if object_key == "Task" and "completed" in payload.values
            else frozenset({object_key})
        ),
        scalar_fields=frozenset(payload.values),
        mutation=True,
    )
    return {"updated": updated}


@router.post("/{object_key}/delete-many")
async def delete_records(
    object_key: str,
    payload: DeleteRecordsRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> dict[str, bool]:
    await services.boundary.execute(
        request,
        lambda actor: services.commands.delete_many(
            actor,
            object_key,
            tuple((item.id, item.expected_version) for item in payload.records),
            payload.model_revision,
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
    )
    return {"deleted": True}


@router.get("/{object_key}/{record_id}")
async def get_record(  # noqa: PLR0913 - HTTP identity, hydration and observation intent
    object_key: str,
    record_id: UUID,
    request: Request,
    services: FromDishka[RecordHttpServices],
    *,
    hydrate_relations: Annotated[
        str | None, Query(alias="hydrateRelations", max_length=8192)
    ] = None,
    observe: Annotated[bool, Query()] = True,
) -> HydratedRecordResponse:
    hydration = None
    if hydrate_relations is not None:
        try:
            hydration = ExplicitRelationHydrationRequest.model_validate_json(
                hydrate_relations
            ).options()
        except ValidationError as error:
            raise RequestValidationError(error.errors()) from error
    record = await services.boundary.execute(
        request,
        lambda actor: services.queries.get(
            actor, object_key, record_id, observe=observe, hydration=hydration
        ),
        record_objects=frozenset({object_key}),
        target=RecordReference(object_key, record_id) if hydration is None else None,
    )
    return HydratedRecordResponse.from_record(record)


@router.post("/{object_key}", status_code=201)
async def create_record(
    object_key: str,
    payload: CreateRecordRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    idempotency_key: Annotated[
        str | None, Header(alias="Idempotency-Key", max_length=128)
    ] = None,
) -> RecordResponse:
    record = await services.boundary.execute(
        request,
        lambda actor: services.commands.create(
            actor,
            object_key,
            RecordCreate(
                payload.model_revision,
                dict(payload.values),
                idempotency_key,
                payload.time_zone,
                payload.title_locale,
                payload.crm_object,
                payload.task_reminders,
                record_id=payload.record_id,
                related_drafts=tuple(
                    draft.command() for draft in payload.related_drafts
                ),
                on_authorized=record_write_diagnostics(
                    request,
                    {
                        *payload.values,
                        *(draft.field_key for draft in payload.related_drafts),
                    },
                ),
            ),
        ),
        record_objects=frozenset(
            {object_key, *(draft.object_key for draft in payload.related_drafts)}
        ),
        mutation=True,
    )
    return RecordResponse.from_record(record)


@router.patch("/{object_key}/{record_id}")
async def update_record(
    object_key: str,
    record_id: UUID,
    payload: UpdateValuesRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> RecordResponse:
    record = await services.boundary.execute(
        request,
        lambda actor: services.commands.update(
            actor,
            object_key,
            record_id,
            RecordPatch(
                payload.expected_version,
                payload.model_revision,
                dict(payload.values),
                payload.time_zone,
                payload.title_locale,
                release_future_reservations=payload.release_future_reservations,
                on_authorized=record_write_diagnostics(request, payload.values),
            ),
        ),
        record_objects=(
            frozenset({"Task", "TaskList"})
            if object_key == "Task" and "completed" in payload.values
            else frozenset({object_key})
        ),
        target=RecordReference(object_key, record_id),
        scalar_fields=frozenset(payload.values),
        mutation=True,
    )
    return RecordResponse.from_record(record)


@router.post("/{object_key}/{record_id}/archive", deprecated=True)
async def archive_record(
    object_key: str,
    record_id: UUID,
    payload: VersionRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> RecordResponse:
    record = await services.boundary.execute(
        request,
        lambda actor: services.commands.archive(
            actor,
            object_key,
            record_id,
            RecordVersionChange(payload.expected_version, payload.model_revision),
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
    )
    return RecordResponse.from_record(record)


@router.post("/{object_key}/{record_id}/restore")
async def restore_record(
    object_key: str,
    record_id: UUID,
    payload: VersionRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> RecordResponse:
    record = await services.boundary.execute(
        request,
        lambda actor: services.commands.restore(
            actor,
            object_key,
            record_id,
            RecordVersionChange(payload.expected_version, payload.model_revision),
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
    )
    return RecordResponse.from_record(record)


@router.delete("/{object_key}/{record_id}")
@router.post("/{object_key}/{record_id}/delete")
async def delete_record(
    object_key: str,
    record_id: UUID,
    payload: VersionRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
) -> dict[str, bool]:
    await services.boundary.execute(
        request,
        lambda actor: services.commands.delete(
            actor,
            object_key,
            record_id,
            RecordVersionChange(payload.expected_version, payload.model_revision),
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
    )
    return {"deleted": True}
