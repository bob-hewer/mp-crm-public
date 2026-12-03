"""Presentation acceptance reuses the isolated identity schema and HTTP harness."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)

if TYPE_CHECKING:
    from mp_crm.core.access.models import PermissionAction, PermissionScope
    from tests.test_access_postgres import Case


if TYPE_CHECKING:
    from uuid import UUID

    import httpx

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

ENTITY = "PresentationTask"


def document(*, date_calendar: bool = False) -> dict[str, object]:
    calendar = (
        {"enabled": True, "startField": "startDate", "endField": "endDate"}
        if date_calendar
        else {
            "enabled": True,
            "startField": "start",
            "endField": "end",
            "durationField": "duration",
            "allDayField": "allDay",
            "colorField": "status",
            "defaultView": "week",
        }
    )
    return {
        "formatVersion": 2,
        "persistence": "physical",
        "key": ENTITY,
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "secret": {"type": "short_text"},
            "status": {
                "type": "enum",
                "defaultValue": "todo",
                "config": {
                    "options": [
                        {"key": "todo", "label": "To do", "color": "#607d8b"},
                        {
                            "key": "in_progress",
                            "label": "In progress",
                            "color": "#0066cc",
                        },
                        {"key": "done", "label": "Done", "color": "#008800"},
                    ]
                },
            },
            "amount": {
                "type": "currency",
                "config": {"currency": "RUB", "precision": 2},
            },
            "start": {"type": "datetime"},
            "end": {"type": "datetime"},
            "duration": {"type": "duration"},
            "allDay": {"type": "boolean", "defaultValue": False},
            "startDate": {"type": "date"},
            "endDate": {"type": "date"},
            "owner": {"type": "relation"},
            "group": {"type": "relation"},
        },
        "relations": {
            "owner": {"kind": "many_to_one", "sourceField": "owner", "target": "User"},
            "group": {"kind": "many_to_one", "sourceField": "group", "target": "Group"},
        },
        "access": {"ownerField": "owner", "groupField": "group"},
        "ui": {
            "recordOpenMode": "side_panel",
            "icon": "calendar",
            "color": "#0066cc",
            "navigation": {"visible": True, "folder": "Work", "order": 20},
            "recordViews": {
                "table": {"enabled": True},
                "kanban": {
                    "enabled": True,
                    "statusField": "status",
                    "createInOptions": ["todo", "in_progress"],
                    "aggregate": {"operation": "sum", "field": "amount"},
                },
                "calendar": calendar,
            },
        },
    }


def layout(
    fields: tuple[str, ...] = ("name", "status", "amount", "secret"),
    *,
    kind: str = "list",
) -> dict[str, object]:
    base: dict[str, object] = {"formatVersion": 2, "entity": ENTITY, "kind": kind}
    if kind == "kanban":
        return base | {"fields": list(fields)}
    return base | {
        "blocks": [
            {
                "key": "main",
                "title": "Task",
                "rows": [
                    {
                        "key": "mainRow",
                        "columns": [{"key": "mainColumn", "fields": list(fields)}],
                    }
                ],
            }
        ]
    }


async def apply(
    harness: IdentityHarness,
    source: dict[str, object] | None = None,
    layouts: tuple[dict[str, object], ...] = (),
) -> None:
    service = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await service.apply_definitions(
            connection,
            [parse_definition(source or document())],
            publication=PublicationOptions(layout_sources=layouts),
        )


async def setup(
    client: httpx.AsyncClient, harness: IdentityHarness, *, date_calendar: bool = False
) -> Case:
    case = await setup_access_scenario(client, harness)
    await apply(
        harness,
        document(date_calendar=date_calendar),
        (layout(), layout(kind="kanban")),
    )
    return case


async def grant(
    harness: IdentityHarness,
    case: Case,
    *,
    scope: PermissionScope = "all",
    denied: tuple[str, ...] = (),
    write: bool = False,
) -> None:
    actions: tuple[PermissionAction, ...] = (
        ("read", "create", "update", "archive", "restore") if write else ("read",)
    )
    rules = tuple(
        Permission(ENTITY, action, "all" if action == "create" else scope)
        for action in actions
    )
    rules += tuple(Permission(ENTITY, "read", "denied", key) for key in denied)
    await permission_rules(harness, case, *rules)
    await assign_test_role(harness, case)


async def create(
    harness: IdentityHarness, actor: UUID, name: str, **values: object
) -> RecordResult:
    command = await harness.container.get(AuthorizedRecordCommands)
    authorization = await harness.container.get(RecordAuthorization)
    uow = await harness.container.get(IUnitOfWork)

    async def resolve_revision() -> str:
        return (await authorization.resolve(actor, ENTITY)).model_revision

    revision = await uow.execute(resolve_revision)
    return await command.create(
        actor, ENTITY, RecordCreate(revision, {"name": name, **values})
    )
