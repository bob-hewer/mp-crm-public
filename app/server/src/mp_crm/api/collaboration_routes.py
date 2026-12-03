"""Authenticated record contributions; blob IO is outside session transactions."""

import asyncio
import base64
import binascii
from datetime import datetime
from typing import Annotated
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, Field

from mp_crm.api.blob_response import BlobResponse
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.collaboration.attachments import RecordAttachments
from mp_crm.core.collaboration.conversations import RecordConversations
from mp_crm.core.collaboration.models import Attachment, FeedFilter
from mp_crm.core.config import Settings
from mp_crm.files.i_storage import IBlobStorage
from mp_crm.files.streams import blob_spool
from mp_crm.records.errors import fail_value

router = APIRouter(
    prefix="/api/collaboration", tags=["Record collaboration"], route_class=DishkaRoute
)


class FeedParameters(BaseModel):
    cursor: int | None = Field(default=None, ge=1)
    author_id: UUID | None = None
    since: datetime | None = None
    until: datetime | None = None
    field: str | None = None
    event_type: str | None = None


class CommentRequest(BaseModel):
    id: UUID
    body: dict[str, object]
    reply_to: UUID | None = Field(default=None, alias="replyTo")
    attachments: list[UUID] = Field(default_factory=lambda: list[UUID](), max_length=20)


class UploadParameters(BaseModel):
    record_id: UUID | None = Field(default=None, alias="recordId")
    field_key: str | None = Field(default=None, alias="fieldKey")
    filename: str = Field(min_length=1, max_length=255)


class UploadRequest(UploadParameters):
    content: str = Field(max_length=70_000_000)


@router.get("/{key}/{record_id}/feed")
async def feed_page(  # noqa: PLR0913 - Explicit HTTP parameters and DI ports.
    key: str,
    record_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    conversations: FromDishka[RecordConversations],
    query: Annotated[FeedParameters, Depends()],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: conversations.feed(
            actor, key, record_id, FeedFilter(**query.model_dump())
        ),
        record_objects=frozenset({key}),
    )


@router.get("/{key}/{record_id}/comments")
async def comments_page(  # noqa: PLR0913 - Explicit HTTP parameters and DI ports.
    key: str,
    record_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    conversations: FromDishka[RecordConversations],
    cursor: UUID | None = None,
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: conversations.comments(actor, key, record_id, cursor),
        record_objects=frozenset({key}),
    )


@router.post("/{key}/{record_id}/comments")
async def post_comment(  # noqa: PLR0913 - Explicit HTTP parameters and DI ports.
    key: str,
    record_id: UUID,
    payload: CommentRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    conversations: FromDishka[RecordConversations],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: conversations.post(
            actor,
            key,
            record_id,
            payload.id,
            payload.body,
            payload.reply_to,
            tuple(payload.attachments),
        ),
        mutation=True,
        record_objects=frozenset({key}),
    )


@router.get("/{key}/{record_id}/attachments")
async def attachment_page(  # noqa: PLR0913 - Explicit HTTP parameters and DI ports.
    key: str,
    record_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    attachments: FromDishka[RecordAttachments],
    offset: int = 0,
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: attachments.page(actor, key, record_id, offset),
        record_objects=frozenset({key}),
    )


@router.get("/{key}/{record_id}/attachments/count")
async def attachment_count(
    key: str,
    record_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    attachments: FromDishka[RecordAttachments],
) -> dict[str, int]:
    return await boundary.execute(
        request,
        lambda actor: attachments.count(actor, key, record_id),
        record_objects=frozenset({key}),
    )


@router.post("/{key}/attachments")
async def upload(  # noqa: PLR0913 - Explicit HTTP parameters and DI ports.
    key: str,
    payload: UploadRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    attachments: FromDishka[RecordAttachments],
    storage: FromDishka[IBlobStorage],
) -> dict[str, object]:
    try:
        content = await asyncio.to_thread(
            base64.b64decode, payload.content, validate=True
        )
    except binascii.Error:
        fail_value("Invalid file encoding")
    prepared = await boundary.execute(
        request,
        lambda actor: attachments.prepare(
            actor, key, payload.record_id, payload.field_key, payload.filename, content
        ),
        mutation=True,
        record_objects=frozenset({key}),
    )
    await storage.put(prepared.blob_key, content)
    return await boundary.execute(
        request,
        lambda actor: attachments.persist(actor, key, prepared),
        mutation=True,
        record_objects=frozenset({key}),
    )


@router.post("/{key}/attachments/upload")
async def upload_stream(  # noqa: PLR0913 - HTTP metadata and explicit authenticated storage ports.
    key: str,
    request: Request,
    payload: Annotated[UploadParameters, Depends()],
    boundary: FromDishka[SessionHttpBoundary],
    attachments: FromDishka[RecordAttachments],
    storage: FromDishka[IBlobStorage],
    settings: FromDishka[Settings],
) -> dict[str, object]:
    await boundary.execute(
        request,
        lambda actor: attachments.authorize_upload(
            actor, key, payload.record_id, payload.field_key
        ),
        mutation=True,
        record_objects=frozenset({key}),
    )
    async with blob_spool() as spool:
        await spool.fill(request.stream(), settings.file_max_bytes)
        prepared = await boundary.execute(
            request,
            lambda actor: attachments.prepare_metadata(
                actor,
                key,
                payload.record_id,
                payload.field_key,
                payload.filename,
                spool.size,
                spool.checksum,
            ),
            mutation=True,
            record_objects=frozenset({key}),
        )
        await storage.put_stream(
            prepared.blob_key, spool.chunks(), spool.size, spool.checksum
        )
        return await boundary.execute(
            request,
            lambda actor: attachments.persist(actor, key, prepared),
            mutation=True,
            record_objects=frozenset({key}),
        )


@router.get("/{key}/attachments/{identity}/info")
async def attachment_info(
    key: str,
    identity: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    attachments: FromDishka[RecordAttachments],
) -> dict[str, object]:
    item = await boundary.execute(
        request,
        lambda actor: attachments.get(actor, key, identity),
        record_objects=frozenset({key}),
    )
    return item.public()


@router.get("/{key}/attachments/{identity}")
async def download(  # noqa: PLR0913 - Shared authenticated storage ports.
    key: str,
    identity: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    attachments: FromDishka[RecordAttachments],
    storage: FromDishka[IBlobStorage],
) -> Response:
    return await _blob_response(
        key, identity, request, boundary, attachments, storage, json_content=True
    )


@router.get("/{key}/attachments/{identity}/download")
async def download_file(  # noqa: PLR0913 - Shared authenticated storage ports.
    key: str,
    identity: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    attachments: FromDishka[RecordAttachments],
    storage: FromDishka[IBlobStorage],
) -> Response:
    return await _blob_response(key, identity, request, boundary, attachments, storage)


async def _blob_response(  # noqa: PLR0913 - Shared HTTP authentication and explicit storage ports.
    key: str,
    identity: UUID,
    request: Request,
    boundary: SessionHttpBoundary,
    attachments: RecordAttachments,
    storage: IBlobStorage,
    *,
    json_content: bool = False,
) -> Response:
    async def authorize() -> Attachment:
        return await boundary.execute(
            request,
            lambda actor: attachments.get(actor, key, identity),
            record_objects=frozenset({key}),
        )

    return BlobResponse(
        await authorize(), storage, authorize, json_content=json_content
    )


@router.get("/storage/status")
async def storage_status(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    authorization: FromDishka[AdministrativeAuthorization],
    storage: FromDishka[IBlobStorage],
) -> dict[str, object]:
    await boundary.execute(
        request,
        lambda actor: authorization.require(actor, "settings", "read"),
        record_objects=frozenset(),
    )
    return {**storage.status(), "connected": await storage.probe()}
