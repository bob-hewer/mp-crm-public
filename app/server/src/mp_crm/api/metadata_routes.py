"""Read-only effective metadata, never raw table names or source paths."""

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.metadata_queries import AuthorizedMetadata

router = APIRouter(
    prefix="/api/metadata/objects", tags=["Effective metadata"], route_class=DishkaRoute
)


@router.get("/{object_key}")
async def object_metadata(
    object_key: str,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    metadata: FromDishka[AuthorizedMetadata],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: metadata.get(actor, object_key, include_detail_layout=True),
        record_objects=frozenset(),
    )
