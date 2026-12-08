"""One authenticated transport for static and allowlisted polymorphic relations."""

from dataclasses import dataclass
from typing import Annotated, Literal

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Depends, Request

from mp_crm.api.access_schemas import PageResponse
from mp_crm.api.relation_schemas import (
    DraftRelationCandidateRequest,
    DraftRelationPageRequest,
    DraftRelationQueryRequest,
    RelationChangeResponse,
    RelationMutationRequest,
    RelationPageRequest,
    RelationPreviewsRequest,
    RelationQueryRequest,
)
from mp_crm.api.relation_services import RelationHttpServices
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest

router = APIRouter(prefix="/api/relations", tags=["Relations"], route_class=DishkaRoute)


@router.post("/draft-query")
async def draft_query(
    payload: DraftRelationPageRequest,
    request: Request,
    services: FromDishka[RelationHttpServices],
) -> PageResponse:
    result = await services.boundary.execute(
        request,
        lambda actor: services.relations.draft_page(
            actor,
            payload.object_key,
            payload.field_key,
            payload.related_object,
            payload.query.to_query(),
            tuple(dict.fromkeys(payload.selected_ids)),
            model_revision=payload.model_revision,
            policy_revision=payload.policy_revision,
        ),
        record_objects=frozenset({payload.object_key}),
        mutation=True,
        read=True,
    )
    return PageResponse.from_page(result)


@dataclass(frozen=True, slots=True)
class RelationRoutePath:
    source_key: str
    relation_key: str


def relation_route_path(source_key: str, relation_key: str) -> RelationRoutePath:
    return RelationRoutePath(source_key, relation_key)


@router.post("/filter-candidates")
async def filter_candidates(
    payload: DraftRelationQueryRequest,
    request: Request,
    services: FromDishka[RelationHttpServices],
) -> PageResponse:
    result = await services.boundary.execute(
        request,
        lambda actor: services.relations.filter_candidates(
            actor,
            payload.object_key,
            payload.field_key,
            payload.related_object,
            payload.query.to_query(),
        ),
        record_objects=frozenset({payload.object_key}),
        mutation=True,
        read=True,
    )
    return PageResponse.from_page(result)


@router.post("/draft-candidates")
async def draft_candidates(
    payload: DraftRelationCandidateRequest,
    request: Request,
    services: FromDishka[RelationHttpServices],
) -> PageResponse:
    result = await services.boundary.execute(
        request,
        lambda actor: services.relations.draft_candidates(
            actor,
            payload.object_key,
            payload.field_key,
            payload.related_object,
            payload.query.to_query(),
            selected=tuple(item.reference() for item in payload.selected),
            selected_ids=payload.compact_selection(),
            unique_context=payload.unique_context,
            allowed_ids=tuple(payload.allowed_ids)
            if payload.allowed_ids is not None
            else None,
        ),
        record_objects=frozenset({payload.object_key}),
        mutation=True,
        read=True,
    )
    return PageResponse.from_page(result)


@router.post("/{source_key}/{relation_key}/query")
async def query_relation(
    source_key: str,
    relation_key: str,
    payload: RelationPageRequest,
    request: Request,
    services: FromDishka[RelationHttpServices],
) -> PageResponse:
    result = await services.boundary.execute(
        request,
        lambda actor: services.relations.page(
            actor,
            RelationAddress(
                source_key,
                relation_key,
                payload.anchor.reference(),
                reverse=payload.direction == "reverse",
            ),
            payload.query.to_query(),
            related_object=payload.related_object,
            record_ids=None
            if payload.record_ids is None
            else tuple(dict.fromkeys(payload.record_ids)),
            selection=payload.selection(),
        ),
        record_objects=frozenset({source_key}),
        mutation=True,
        read=True,
    )
    return PageResponse.from_page(result)


@router.post("/{source_key}/{relation_key}/previews")
async def relation_previews(
    source_key: str,
    relation_key: str,
    payload: RelationPreviewsRequest,
    request: Request,
    services: FromDishka[RelationHttpServices],
) -> dict[str, PageResponse]:
    result = await services.boundary.execute(
        request,
        lambda actor: services.relations.previews(
            actor,
            tuple(
                RelationAddress(
                    source_key,
                    relation_key,
                    anchor.reference(),
                    reverse=payload.direction == "reverse",
                )
                for anchor in payload.anchors
            ),
            payload.related_object,
        ),
        record_objects=frozenset({source_key}),
        mutation=True,
        read=True,
    )
    return {str(key): PageResponse.from_page(page) for key, page in result.items()}


@router.post("/{source_key}/{relation_key}/candidates")
async def relation_candidates(
    source_key: str,
    relation_key: str,
    payload: RelationQueryRequest,
    request: Request,
    services: FromDishka[RelationHttpServices],
) -> PageResponse:
    result = await services.boundary.execute(
        request,
        lambda actor: services.relations.candidates(
            actor,
            RelationAddress(
                source_key,
                relation_key,
                payload.anchor.reference(),
                reverse=payload.direction == "reverse",
            ),
            payload.query.to_query(),
            related_object=payload.related_object,
            selected=tuple(item.reference() for item in payload.selected),
            selected_ids=payload.compact_selection(),
        ),
        record_objects=frozenset({source_key}),
        mutation=True,
        read=True,
    )
    return PageResponse.from_page(result)


@router.post("/{source_key}/{relation_key}/{operation}")
async def change_relation(
    route: Annotated[RelationRoutePath, Depends(relation_route_path)],
    operation: Literal["link", "unlink", "set"],
    payload: RelationMutationRequest,
    request: Request,
    services: FromDishka[RelationHttpServices],
) -> RelationChangeResponse:
    result = await services.boundary.execute(
        request,
        lambda actor: services.relations.mutate(
            actor,
            RelationRequest(
                RelationAddress(
                    route.source_key,
                    route.relation_key,
                    payload.anchor.reference(),
                    reverse=payload.direction == "reverse",
                ),
                payload.expected_version,
                payload.model_revision,
                operation,
                None if payload.target is None else payload.target.reference(),
            ),
            standalone=True,
        ),
        record_objects=frozenset({route.source_key, payload.target.object_key})
        if (route.source_key, route.relation_key) == ("Task", "contexts")
        and payload.target
        else frozenset({route.source_key}),
        mutation=True,
    )
    return RelationChangeResponse.from_change(result)
