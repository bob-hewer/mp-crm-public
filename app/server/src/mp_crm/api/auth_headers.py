"""ASGI request bounds and non-cacheable authentication responses."""

import json
import logging
import re
from http import HTTPStatus
from uuid import UUID, uuid4

from starlette.datastructures import MutableHeaders
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from mp_crm.api.backup_upload_guard import BACKUP_UPLOAD_PATHS
from mp_crm.api.error_registry import classified_error
from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.execution.live_receipts import (
    collect_live_receipts,
    response_live_receipt,
)
from mp_crm.core.execution.profiling import request_profile

logger = logging.getLogger("uvicorn.error.mp_crm_request_profile")

EXCHANGE_BODY_PATH = re.compile(
    r"/api/records/[A-Z][A-Za-z0-9]{0,62}/(?:import(?:/preview)?|export|update-many|delete-many)"
)
MAX_EXCHANGE_BODY_BYTES = 16 * 1024 * 1024
MAX_AUTH_BODY_BYTES = 65_536
MAX_CONFIGURATION_BODY_BYTES = 2_097_152
MAX_RECORD_BODY_BYTES = 2_200_000
RECORD_BODY_PATH = re.compile(
    r"/api/records/[A-Za-z][A-Za-z0-9_]*(?:/[0-9a-fA-F-]{36}|/preview)?"
)
UPLOAD_BODY_PATH = re.compile(r"/api/collaboration/[A-Za-z][A-Za-z0-9_]*/attachments")
STREAM_UPLOAD_PATH = re.compile(
    r"/api/collaboration/[A-Za-z][A-Za-z0-9_]*/attachments/upload"
)
PIPELINE_BODY_PATH = re.compile(r"/api/pipelines/[A-Z][A-Za-z0-9]{0,62}(?:/activate)?")
CONFIGURATION_BODY_PATHS = frozenset(
    {
        "/api/admin/configuration/plan",
        "/api/admin/configuration/resources",
        "/api/admin/configuration/publish",
    }
)


def _response_sender(scope: Scope, send: Send, correlation: str) -> Send:
    protected = scope["path"].startswith("/api/")

    async def send_headers(message: Message) -> None:
        if message["type"] == "http.response.start":
            headers = MutableHeaders(scope=message)
            headers["X-Request-ID"] = correlation
            receipt = response_live_receipt()
            if (
                receipt is not None
                and HTTPStatus.OK <= message["status"] < HTTPStatus.MULTIPLE_CHOICES
            ):
                headers["X-MP-Commit-Ids"] = receipt
            headers["X-Content-Type-Options"] = "nosniff"
            if protected:
                headers["Cache-Control"] = (
                    "private, no-store"
                    if scope["path"] in {"/api/openapi.json", "/api/docs"}
                    else "no-store"
                )
                headers["Pragma"] = "no-cache"
        await send(message)

    return send_headers


class AuthHeadersMiddleware:
    def __init__(
        self,
        app: ASGIApp,
        *,
        file_max_bytes: int = 10_485_760,
        request_profiling_enabled: bool = False,
    ) -> None:
        self._app = app
        self._upload_body_bytes = 4 * ((file_max_bytes + 2) // 3) + MAX_AUTH_BODY_BYTES
        self._request_profiling_enabled = request_profiling_enabled

    def _body_limit(self, path: str) -> int:
        if EXCHANGE_BODY_PATH.fullmatch(path):
            return MAX_EXCHANGE_BODY_BYTES
        if path in CONFIGURATION_BODY_PATHS or PIPELINE_BODY_PATH.fullmatch(path):
            return MAX_CONFIGURATION_BODY_BYTES
        if UPLOAD_BODY_PATH.fullmatch(path):
            return self._upload_body_bytes
        if RECORD_BODY_PATH.fullmatch(path):
            return MAX_RECORD_BODY_BYTES
        return MAX_AUTH_BODY_BYTES

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._app(scope, receive, send)
            return
        correlation = str(uuid4())
        scope.setdefault("state", {})["correlation_id"] = correlation
        if not self._request_profiling_enabled:
            await self._http(scope, receive, send, correlation)
            return
        status: int | None = None

        async def measured_send(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
                profile.response_started()
            await send(message)

        with request_profile() as profile:
            try:
                await self._http(scope, receive, measured_send, correlation)
            finally:
                route: object = scope.get("route")
                path: object = getattr(route, "path", None)
                logger.info(
                    json.dumps(
                        {
                            "type": "request.profile",
                            "correlationId": correlation,
                            "method": scope["method"],
                            "route": path if isinstance(path, str) else "<unresolved>",
                            "status": status,
                            **profile.summary(),
                        }
                    )
                )

    async def _http(
        self, scope: Scope, receive: Receive, send: Send, correlation: str
    ) -> None:
        protected = scope["path"].startswith("/api/")

        send_headers = _response_sender(scope, send, correlation)

        if (
            protected
            and scope["method"] in {"POST", "PUT", "PATCH"}
            and not STREAM_UPLOAD_PATH.fullmatch(scope["path"])
            and not (scope["method"] == "POST" and scope["path"] in BACKUP_UPLOAD_PATHS)
        ):
            maximum = self._body_limit(scope["path"])
            parts: list[bytes] = []
            size = 0
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                body = message.get("body", b"")
                size += len(body)
                if size > maximum:
                    response = JSONResponse(
                        status_code=413,
                        content={
                            "error": classified_error(
                                "REQUEST_TOO_LARGE",
                                "Request body is too large",
                                correlation,
                            )
                        },
                    )
                    await response(scope, receive, send_headers)
                    return
                parts.append(body)
                if not message.get("more_body", False):
                    break
            body = b"".join(parts)
            consumed = False

            async def replay() -> Message:
                nonlocal consumed
                if not consumed:
                    consumed = True
                    return {"type": "http.request", "body": body, "more_body": False}
                return await receive()

            with (
                collect_live_receipts(),
                execution_context(
                    ExecutionContext(None, None, UUID(correlation), origin="api")
                ),
            ):
                await self._app(scope, replay, send_headers)
            return
        with (
            collect_live_receipts(),
            execution_context(
                ExecutionContext(None, None, UUID(correlation), origin="api")
            ),
        ):
            await self._app(scope, receive, send_headers)
