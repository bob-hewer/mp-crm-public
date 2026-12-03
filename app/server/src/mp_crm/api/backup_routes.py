"""Administrative archive transport. Authenticate before reading the ZIP body."""

import base64
import binascii

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request, Response
from pydantic import Field

from mp_crm.api.auth_schemas import CommandModel
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.configuration.backup_archive import MAX_COMPRESSED, InvalidBackupError
from mp_crm.orm.configuration.backup_administration import BackupAdministration

router = APIRouter(prefix="/api/admin/backup", tags=["Backup"], route_class=DishkaRoute)


class ExportSelection(CommandModel):
    selection: list[str] = Field(max_length=10000)


class RestoreSelection(CommandModel):
    archive: str = Field(max_length=4 * ((MAX_COMPRESSED + 2) // 3))
    selection: list[str] | None = Field(default=None, max_length=10000)
    fields: dict[str, list[str]] = Field(default_factory=dict[str, list[str]])
    replacements: dict[str, str] = Field(default_factory=dict[str, str])

    def content(self) -> bytes:
        try:
            return base64.b64decode(self.archive, validate=True)
        except (ValueError, binascii.Error) as exc:
            msg = "Invalid backup file encoding"
            raise InvalidBackupError(msg) from exc


@router.get("/catalogue")
async def catalogue(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[BackupAdministration],
) -> list[str]:
    return await service.records.uow.execute(
        lambda: boundary.execute(request, service.catalogue), read=True, snapshot=True
    )


@router.post("/export")
async def export(
    payload: ExportSelection,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[BackupAdministration],
) -> Response:
    async def download() -> bytes:
        return await boundary.execute(
            request,
            lambda actor: service.export(actor, payload.selection),
            mutation=True,
            read=True,
        )

    content = await service.records.uow.execute(download, read=True, snapshot=True)
    return Response(
        content,
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": 'attachment; filename="mp-crm.zip"',
            "Cache-Control": "no-store",
        },
    )


@router.post("/preview")
async def preview(
    payload: RestoreSelection,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[BackupAdministration],
) -> dict[str, object]:
    async def inspect_archive() -> dict[str, object]:
        return await boundary.execute(
            request,
            lambda actor: service.process(
                actor,
                payload.content(),
                payload.selection,
                payload.replacements,
                apply=False,
                fields=payload.fields,
            ),
            mutation=True,
            read=True,
        )

    report = await service.records.uow.execute(
        inspect_archive, read=True, snapshot=True
    )
    if report.get("issues"):
        report["correlationId"] = request.state.correlation_id
    return report


@router.post("/restore")
async def restore(
    payload: RestoreSelection,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[BackupAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: service.process(
            actor,
            payload.content(),
            payload.selection,
            payload.replacements,
            apply=True,
            fields=payload.fields,
        ),
        mutation=True,
    )
