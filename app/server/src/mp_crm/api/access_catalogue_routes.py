"""Shared transport for metadata-driven Group/Role catalogues."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request

from mp_crm.api.access_schemas import (
    CatalogueUpdateValuesRequest,
    CatalogueValuesRequest,
    DisabledRequest,
)
from mp_crm.api.access_services import AccessHttpServices
from mp_crm.api.auth_schemas import RecordResponse
from mp_crm.core.access.models import AccessEntity


def catalogue_router(prefix: str, entity: AccessEntity) -> APIRouter:
    router = APIRouter(
        prefix=prefix, tags=[f"System {entity}"], route_class=DishkaRoute
    )

    @router.get("", operation_id=f"list{entity}")
    async def list_records(
        request: Request,
        services: FromDishka[AccessHttpServices],
        limit: int = 50,
        offset: int = 0,
        search: str | None = None,
    ) -> list[RecordResponse]:
        records = await services.boundary.execute(
            request,
            lambda actor: services.catalogue.list_records(
                actor,
                entity,
                limit=limit,
                offset=offset,
                search=search,
            ),
        )
        return [RecordResponse.from_record(record) for record in records]

    @router.get("/{record_id}", operation_id=f"get{entity}")
    async def get_record(
        record_id: UUID,
        request: Request,
        services: FromDishka[AccessHttpServices],
    ) -> RecordResponse:
        record = await services.boundary.execute(
            request, lambda actor: services.catalogue.get(actor, entity, record_id)
        )
        return RecordResponse.from_record(record)

    @router.post(
        "",
        status_code=201,
        operation_id=f"create{entity}",
    )
    async def create_record(
        payload: CatalogueValuesRequest,
        request: Request,
        services: FromDishka[AccessHttpServices],
    ) -> RecordResponse:
        record = await services.boundary.execute(
            request,
            lambda actor: services.catalogue.create(
                actor,
                entity,
                dict(payload.values),
                record_id=payload.record_id,
            ),
            mutation=True,
        )
        return RecordResponse.from_record(record)

    @router.patch("/{record_id}", operation_id=f"update{entity}")
    async def update_record(
        record_id: UUID,
        payload: CatalogueUpdateValuesRequest,
        request: Request,
        services: FromDishka[AccessHttpServices],
    ) -> RecordResponse:
        record = await services.boundary.execute(
            request,
            lambda actor: services.catalogue.update(
                actor,
                entity,
                record_id,
                payload.expected_version,
                dict(payload.values),
                title_locale=payload.title_locale,
            ),
            mutation=True,
        )
        return RecordResponse.from_record(record)

    @router.put(
        "/{record_id}/disabled",
        operation_id=f"disable{entity}",
    )
    async def disable_record(
        record_id: UUID,
        payload: DisabledRequest,
        request: Request,
        services: FromDishka[AccessHttpServices],
    ) -> RecordResponse:
        record = await services.boundary.execute(
            request,
            lambda actor: services.catalogue.set_disabled(
                actor,
                entity,
                record_id,
                payload.expected_version,
                disabled=payload.disabled,
            ),
            mutation=True,
        )
        return RecordResponse.from_record(record)

    return router


groups_router = catalogue_router("/api/iam/groups", "Group")
roles_router = catalogue_router("/api/iam/roles", "Role")
