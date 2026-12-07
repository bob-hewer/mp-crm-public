"""Configuration transport does not choose paths, run SQL, or create schema services."""

from typing import Literal

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request

from mp_crm.api.configuration_schemas import (
    BundleRequest,
    LifecycleRequest,
    PublishBundleRequest,
    ResourceChangesRequest,
    TableColoringRequest,
    ViewFieldOptionsRequest,
    ViewFieldOptionsResponse,
)
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.lifecycle import LifecycleCommand
from mp_crm.core.metadata.editor_catalogue import EditorCatalogue

router = APIRouter(
    prefix="/api/admin/configuration",
    tags=["Configuration publication"],
    route_class=DishkaRoute,
)


@router.get("/export")
async def export_bundle(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    administration: FromDishka[ConfigurationAdministration],
) -> dict[str, object]:
    return await boundary.execute(request, administration.export)


@router.post("/plan")
async def plan(
    payload: BundleRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    administration: FromDishka[ConfigurationAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: administration.preview(
            actor,
            payload.bundle,
            added_fields=payload.added_fields,
            confirmed_field_ids=frozenset(payload.confirmed_field_ids),
        ),
        mutation=True,
    )


@router.post("/publish")
async def publish(
    payload: PublishBundleRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    administration: FromDishka[ConfigurationAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: administration.publish(
            actor,
            payload.bundle,
            expected_revision=payload.expected_revision,
            expected_source_digest=payload.expected_source_digest,
            added_fields=payload.added_fields,
            confirmed_field_ids=frozenset(payload.confirmed_field_ids),
        ),
        mutation=True,
    )


@router.get("/objects/{object_key}/table-coloring")
async def table_coloring(
    object_key: str,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    administration: FromDishka[ConfigurationAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: administration.table_coloring(actor, object_key),
        record_objects=frozenset(),
    )


@router.put("/objects/{object_key}/table-coloring")
async def save_table_coloring(
    object_key: str,
    payload: TableColoringRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    administration: FromDishka[ConfigurationAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: administration.save_table_coloring(
            actor, object_key, payload.expected_revision, payload.coloring
        ),
        mutation=True,
    )


@router.post("/resources")
async def save_resources(
    payload: ResourceChangesRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    administration: FromDishka[ConfigurationAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: administration.save_resources(
            actor,
            payload.expected_revision,
            dict(payload.changes),
            frozenset(
                (item.object_key, item.field_key) for item in payload.layout_fields
            ),
        ),
        mutation=True,
    )


@router.post("/files/{operation}")
async def apply_files(
    operation: Literal["reload", "rebuild"],
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    administration: FromDishka[ConfigurationAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: administration.apply_files(actor, rebuild=operation == "rebuild"),
        mutation=True,
    )


@router.get("/editor")
async def editor(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    catalogue: FromDishka[EditorCatalogue],
) -> dict[str, object]:
    return await boundary.execute(request, catalogue.get)


@router.post("/editor/view-fields")
async def editor_view_fields(
    payload: ViewFieldOptionsRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    catalogue: FromDishka[EditorCatalogue],
) -> ViewFieldOptionsResponse:
    result = await boundary.execute(
        request,
        lambda actor: catalogue.view_fields(
            actor, payload.entity, catalogs=payload.catalogs
        ),
        mutation=True,
        read=True,
    )
    return ViewFieldOptionsResponse.model_validate(result)


@router.post("/lifecycle")
async def lifecycle(
    payload: LifecycleRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    administration: FromDishka[ConfigurationAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: administration.lifecycle(
            actor,
            LifecycleCommand(
                payload.object_key,
                payload.kind,
                payload.key,
                payload.operation,
                payload.expected_revision,
                payload.confirmation,
            ),
        ),
        mutation=True,
    )
