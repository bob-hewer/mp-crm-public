"""Route the existing authenticated publication operations to an isolated process."""

import json
import re
from collections.abc import Awaitable, Callable
from http import HTTPStatus

from httpx import AsyncClient, HTTPError
from starlette.requests import Request
from starlette.responses import Response
from starlette.types import ASGIApp, Receive, Scope, Send

from mp_crm.api.backup_upload_guard import MAX_ARCHIVE_REQUEST
from mp_crm.api.error_handlers import error_response

_FORWARDED_HEADERS = frozenset(
    {
        "authorization",
        "cookie",
        "origin",
        "referer",
        "sec-fetch-site",
        "x-csrf-token",
        "content-type",
        "x-request-id",
        "x-mp-ignore-n8n-trigger",
        "x-mp-ignore-workflows",
        "idempotency-key",
    }
)
STARTUP_PATH = "/_internal/metadata/startup"
_TABLE_COLORING_PATH = re.compile(
    r"/api/admin/configuration/objects/[A-Z][A-Za-z0-9]{0,62}/table-coloring"
)
_MAX_BODY_BYTES = 16 * 1024 * 1024


def is_publication(method: str, path: str) -> bool:
    if method == "PUT" and (
        _TABLE_COLORING_PATH.fullmatch(path)
        or re.fullmatch(r"/api/pipelines/[A-Z][A-Za-z0-9]{0,62}", path)
    ):
        return True
    return method == "POST" and (
        path
        in {
            "/api/admin/configuration/publish",
            "/api/admin/configuration/lifecycle",
            "/api/admin/configuration/files/reload",
            "/api/admin/configuration/files/rebuild",
            "/api/admin/configuration/resources",
            "/api/admin/configuration/retirements/resolve",
            "/api/workflows/service-fields",
        }
        or re.fullmatch(
            r"/api/records/[A-Z][A-Za-z0-9]{0,62}/fields/[a-z][A-Za-z0-9]{0,62}/options",
            path,
        )
        is not None
        or re.fullmatch(r"/api/records/[A-Z][A-Za-z0-9]{0,62}/import", path) is not None
        or re.fullmatch(r"/api/workflows/(?:actions/)?[0-9a-fA-F-]{36}", path)
        is not None
        or re.fullmatch(r"/api/pipelines/[A-Z][A-Za-z0-9]{0,62}/activate", path)
        is not None
    )


class PublicationProxy:
    def __init__(
        self,
        app: ASGIApp,
        *,
        publisher_url: str,
        restore_url: str = "",
        reconcile: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        self._app = app
        self._url = publisher_url
        self._restore_url = restore_url
        self._reconcile = reconcile

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        restore = (
            scope["type"] == "http"
            and scope["method"] == "POST"
            and scope["path"] == "/api/admin/backup/restore"
        )
        if scope["type"] != "http" or (
            not restore and not is_publication(scope["method"], scope["path"])
        ):
            await self._app(scope, receive, send)
            return
        request = Request(scope, receive)
        if restore and not self._restore_url:
            await error_response(
                request,
                503,
                "CONFIGURATION_UNAVAILABLE",
                "Restore service is unavailable",
            )(scope, receive, send)
            return
        content = bytearray()
        limit = (
            MAX_ARCHIVE_REQUEST
            if scope["path"] == "/api/admin/backup/restore"
            else _MAX_BODY_BYTES
        )
        async for chunk in request.stream():
            content.extend(chunk)
            if len(content) > limit:
                await error_response(
                    request,
                    413,
                    "PAYLOAD_TOO_LARGE",
                    "Publication request is too large",
                )(scope, receive, send)
                return
        try:
            async with AsyncClient(
                timeout=300 if restore else 60, follow_redirects=False, trust_env=False
            ) as client:
                result = await client.request(
                    scope["method"],
                    (self._restore_url if restore else self._url) + scope["path"],
                    content=bytes(content),
                    headers={
                        key: value
                        for key, value in request.headers.items()
                        if key in _FORWARDED_HEADERS
                    },
                )
            if (
                result.status_code >= HTTPStatus.INTERNAL_SERVER_ERROR
                or result.status_code < HTTPStatus.OK
                or HTTPStatus.MULTIPLE_CHOICES
                <= result.status_code
                < HTTPStatus.BAD_REQUEST
            ):
                response = error_response(
                    request,
                    503,
                    "CONFIGURATION_UNAVAILABLE",
                    "Publication service is unavailable",
                )
            else:
                # The publisher has already refreshed the shared UI pointer. Only
                # schema publications also reconcile local identities and roots.
                presentation_only = (
                    result.is_success
                    and (
                        scope["path"] == "/api/admin/configuration/resources"
                        or _TABLE_COLORING_PATH.fullmatch(scope["path"])
                    )
                    and json.loads(result.content).get("presentationOnly") is True
                )
                if (
                    result.is_success
                    and not presentation_only
                    and self._reconcile is not None
                ):
                    await self._reconcile()
                response = Response(
                    result.content,
                    status_code=result.status_code,
                    media_type="application/json",
                    headers={"Cache-Control": "no-store"},
                )
        except HTTPError:
            response = error_response(
                request,
                503,
                "CONFIGURATION_UNAVAILABLE",
                "Publication service is unavailable",
            )
        await response(scope, receive, send)


class PublisherOnly:
    """Even on its private network the publisher exposes no general API commands."""

    def __init__(self, app: ASGIApp, *, restore_only: bool = False) -> None:
        self._app = app
        self._restore_only = restore_only

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        if scope["type"] == "http" and not (
            (
                (
                    scope["method"] == "POST"
                    and scope["path"] == "/api/admin/backup/restore"
                )
                if self._restore_only
                else (
                    is_publication(scope["method"], scope["path"])
                    or (scope["method"] == "POST" and scope["path"] == STARTUP_PATH)
                )
            )
            or (
                scope["method"] == "GET"
                and scope["path"] in {"/api/health/live", "/api/health/ready"}
            )
        ):
            await Response(status_code=404)(scope, receive, send)
            return
        await self._app(scope, receive, send)
