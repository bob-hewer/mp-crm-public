"""Authenticated record import transport."""

from typing import Annotated

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Header, Request
from pydantic import Field

from mp_crm.api.auth_schemas import CommandModel
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.import_values import (
    ImportCell,
    ImportColumn,
    ImportTable,
    RelationFallback,
    RelationFallbackMode,
    UserFallback,
)
from mp_crm.core.access.record_import import RecordImport
from mp_crm.core.config import Settings
from mp_crm.core.execution.transaction_wait import extended_transaction_wait

router = APIRouter(
    prefix="/api/records", tags=["Authorized records"], route_class=DishkaRoute
)


class NewImportField(CommandModel):
    label: str = Field(min_length=1, max_length=255)
    type: str = Field(min_length=1, max_length=63)


class ImportMapping(CommandModel):
    column: int = Field(ge=0)
    field: str = Field(min_length=1, max_length=63)
    new_field: NewImportField | None = Field(default=None, alias="newField")


class ImportRelationFallback(CommandModel):
    mode: RelationFallbackMode
    field: str | None = Field(default=None, min_length=1, max_length=63)


class ImportRequest(CommandModel):
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    headers: list[str] = Field(min_length=1, max_length=512)
    rows: list[Annotated[list[ImportCell], Field(max_length=512)]] = Field(
        min_length=1, max_length=10000
    )
    mapping: list[ImportMapping] = Field(min_length=1, max_length=512)
    time_zone: str | None = Field(
        default=None, alias="timeZone", min_length=1, max_length=100
    )
    user_fallback: UserFallback = Field(default="system", alias="userFallback")
    relation_fallbacks: dict[str, ImportRelationFallback] = Field(
        default_factory=dict, alias="relationFallbacks", max_length=512
    )
    title_locale: str = Field(
        default="en",
        alias="titleLocale",
        pattern=r"^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$",
    )

    def table(self, time_zone: str) -> ImportTable:
        return ImportTable(
            self.model_revision,
            self.headers,
            self.rows,
            tuple(
                ImportColumn(
                    item.column,
                    item.field,
                    (item.new_field.label, item.new_field.type)
                    if item.new_field
                    else None,
                )
                for item in self.mapping
            ),
            self.time_zone or time_zone,
            self.title_locale,
            self.user_fallback,
            {
                key: RelationFallback(policy.mode, policy.field)
                for key, policy in self.relation_fallbacks.items()
            },
        )


@router.post("/{object_key}/import/preview")
async def preview_import(  # noqa: PLR0913 - request and application services.
    object_key: str,
    payload: ImportRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    importer: FromDishka[RecordImport],
    settings: FromDishka[Settings],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: importer.preview(
            actor, object_key, payload.table(settings.time_zone)
        ),
        mutation=True,
        read=True,
    )


@router.post("/{object_key}/import")
async def import_records(  # noqa: PLR0913 - request, application services and replay key.
    object_key: str,
    payload: ImportRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    importer: FromDishka[RecordImport],
    settings: FromDishka[Settings],
    idempotency_key: Annotated[
        str | None, Header(alias="Idempotency-Key", max_length=128)
    ] = None,
) -> dict[str, int]:
    table = payload.table(settings.time_zone)
    with extended_transaction_wait():
        count = await boundary.execute(
            request,
            lambda actor: importer.apply(actor, object_key, table, idempotency_key),
            mutation=True,
        )
    return {"created": count}
