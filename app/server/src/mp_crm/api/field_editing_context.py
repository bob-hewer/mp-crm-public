"""Bounded HTTP edit tokens carried through the existing application transaction."""

from typing import Annotated
from uuid import UUID

from pydantic import Field, RootModel, ValidationError
from starlette.datastructures import Headers
from starlette.requests import Request
from starlette.types import ASGIApp, Receive, Scope, Send

from mp_crm.api.error_handlers import error_response
from mp_crm.records.field_editing import EDIT_TOKENS

MAX_HEADER_SIZE = 8192


class EditTokens(RootModel[dict[Annotated[str, Field(max_length=200)], UUID]]):
    root: dict[Annotated[str, Field(max_length=200)], UUID] = Field(max_length=32)


class FieldEditingContextMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self._app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._app(scope, receive, send)
            return
        raw = Headers(scope=scope).get("x-field-editing", "{}")
        try:
            value = EditTokens.model_validate_json(
                raw if len(raw) <= MAX_HEADER_SIZE else ""
            )
        except ValidationError:
            response = error_response(
                Request(scope),
                400,
                "INVALID_EDIT_TOKENS",
                "Invalid field editing tokens",
            )
            await response(scope, receive, send)
            return
        context = EDIT_TOKENS.set(
            {key: str(token) for key, token in value.root.items()}
        )
        try:
            await self._app(scope, receive, send)
        finally:
            EDIT_TOKENS.reset(context)
