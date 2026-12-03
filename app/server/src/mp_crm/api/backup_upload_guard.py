"""Authenticate archive uploads before buffering and cap chunked bodies."""

from collections.abc import Awaitable, Callable

from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from mp_crm.api.error_handlers import error_response, expected_error
from mp_crm.core.configuration.backup_archive import MAX_COMPRESSED

MAX_ARCHIVE_REQUEST = 4 * ((MAX_COMPRESSED + 2) // 3) + 2 * 1024 * 1024
BACKUP_UPLOAD_PATHS = frozenset(
    {"/api/admin/backup/preview", "/api/admin/backup/restore"}
)


class BackupUploadGuard:
    def __init__(
        self, app: ASGIApp, authorize: Callable[[Request], Awaitable[None]]
    ) -> None:
        self.app, self.authorize = app, authorize

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or scope["method"] != "POST"
            or scope["path"] not in BACKUP_UPLOAD_PATHS
        ):
            await self.app(scope, receive, send)
            return
        request = Request(scope, receive)
        try:
            await self.authorize(request)
        except Exception as exc:  # noqa: BLE001 - common HTTP exception mapping.
            response = await expected_error(request, exc)
            await response(scope, receive, send)
            return
        raw_length = request.headers.get("content-length", "0")
        if (
            not raw_length.isdecimal()
            or len(raw_length) > len(str(MAX_ARCHIVE_REQUEST))
            or int(raw_length) > MAX_ARCHIVE_REQUEST
        ):
            await error_response(
                request, 413, "PAYLOAD_TOO_LARGE", "Backup request exceeds maximum size"
            )(scope, receive, send)
            return
        size = 0

        async def limited() -> Message:
            nonlocal size
            message = await receive()
            size += len(message.get("body", b""))
            if size > MAX_ARCHIVE_REQUEST:
                raise HTTPException(413)
            return message

        try:
            await self.app(scope, limited, send)
        except HTTPException as exc:
            await (await expected_error(request, exc))(scope, receive, send)
