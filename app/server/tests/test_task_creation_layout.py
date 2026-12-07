"""Task destinations use the authorized view layout during creation, too."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID

import httpx
import pytest
from dishka import Provider, Scope, make_async_container
from dishka.integrations.fastapi import setup_dishka
from fastapi import FastAPI

from mp_crm.api.error_handlers import install_error_handlers
from mp_crm.api.presentation_services import UIHttpServices
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.api.ui_routes import router
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.presentation.card_layouts import CARD_LAYOUT_FORMAT_VERSION
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.presentation.layouts import LayoutDocument, parse_layout
from mp_crm.presentation.widget_migration import migrate_record_layout
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordNotFoundError, ValueValidationError
from mp_crm.records.reader import RecordReader
from tests.test_identity_unit import DirectUnitOfWork
from tests.value_assertions import nested_value
from tests.workspace_access_support import crm_policy

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from fastapi import Request

    from mp_crm.core.access.models import RecordAction

ACTOR_ID = UUID("10000000-0000-4000-8000-000000000001")
LIST_ID = UUID("20000000-0000-4000-8000-000000000002")


class MemoryLayouts:
    def __init__(
        self, detail: LayoutDocument, *, prepared: LayoutDocument | None
    ) -> None:
        self.detail = detail
        self.prepared_detail = prepared

    async def prepared(self, object_id: UUID, kind: str) -> LayoutDocument | None:
        del object_id
        return self.prepared_detail if kind == "detail" else None

    async def get(self, object_id: UUID, kind: str) -> LayoutDocument | None:
        return await self.source(object_id, kind)

    async def source(self, object_id: UUID, kind: str) -> LayoutDocument | None:
        del object_id
        return self.detail if kind == "detail" else None


def field_widget(key: str, y: int) -> dict[str, object]:
    return {
        "kind": "field",
        "id": f"field-{key}",
        "field": key,
        "x": 0,
        "y": y,
        "width": 12,
        "height": 1,
    }


def queries_for(
    *,
    prepared: bool = False,
    task_actions: tuple[RecordAction, ...] = ("read", "create"),
    destination_readable: bool = True,
    list_visible: bool = True,
) -> LayoutQueries:
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "Task",
            "titleField": "name",
            "fields": {
                key: {"type": "short_text"}
                for key in (
                    "name",
                    "base",
                    "inboxField",
                    "listField",
                    "crmField",
                    "secret",
                )
            },
        }
    )
    main = [field_widget("name", 0), field_widget("base", 1), field_widget("secret", 2)]
    source: dict[str, object] = {
        "formatVersion": 4,
        "entity": "Task",
        "kind": "detail",
        "main": {
            "id": "task-main",
            "kind": "group",
            "title": "Authored main",
            "x": 0,
            "y": 0,
            "width": 12,
            "height": 4,
            "children": main,
        },
        "leftWidgets": [],
        "tabs": [{"id": "notes", "title": "Authored details", "widgets": []}],
        "startTab": "notes",
        "taskFieldScopes": {"base": "all"},
        "taskListTemplates": {
            destination: [
                field_widget("name", 0),
                field_widget(field, 1),
                field_widget("secret", 2),
            ]
            for destination, field in (
                ("inbox", "inboxField"),
                (f"list:{LIST_ID}", "listField"),
                ("crm:Project", "crmField"),
            )
        },
    }
    document = parse_layout(source, definition)
    permissions = (
        Permission("$admin.tasks", "read", "all"),
        *(Permission("Task", action, "all") for action in task_actions),
        Permission("Task", "read", "denied", "secret"),
        Permission("TaskList", "read", "all" if destination_readable else "denied"),
        Permission("Project", "read", "all" if destination_readable else "denied"),
    )
    policy = crm_policy(1, permissions)
    decisions = {"Task": RecordDecision(definition, policy, actor_id=ACTOR_ID)}
    for key in ("TaskList", "Project"):
        destination = parse_definition(
            {
                "formatVersion": 2,
                "key": key,
                "titleField": "name",
                "fields": {"name": {"type": "short_text"}},
            }
        )
        decisions[key] = RecordDecision(destination, policy, actor_id=ACTOR_ID)

    async def resolve(
        actor_id: UUID, key: str, *, reference: bool = False
    ) -> RecordDecision:
        del reference
        assert actor_id == ACTOR_ID
        return decisions[key]

    authorization = MagicMock(spec=RecordAuthorization)
    authorization.resolve = AsyncMock(side_effect=resolve)
    reader = MagicMock(spec=RecordReader)
    reader.visible_ids = AsyncMock(return_value=(LIST_ID,) if list_visible else ())
    return LayoutQueries(
        DirectUnitOfWork(),
        authorization,
        MemoryLayouts(
            document,
            prepared=migrate_record_layout(document, [document], definition)
            if prepared
            else None,
        ),
        RecordScope(reader),
    )


@pytest.mark.parametrize("prepared", [False, True])
@pytest.mark.parametrize("kind", ["detail", "create", "mobile_create"])
@pytest.mark.parametrize(
    ("destination", "field"),
    [
        ("inbox", "inboxField"),
        (f"list:{LIST_ID}", "listField"),
        ("crm:Project", "crmField"),
    ],
)
def test_task_creation_projects_the_canonical_view_layout(
    destination: str, field: str, kind: str, *, prepared: bool
) -> None:
    async def scenario() -> None:
        queries = queries_for(prepared=prepared)
        layout = await queries.for_task_creation(ACTOR_ID, kind, destination)
        assert layout["kind"] == "detail"
        assert layout["formatVersion"] == CARD_LAYOUT_FORMAT_VERSION
        assert [
            widget["field"]
            for widget in cast(
                "list[dict[str, object]]", nested_value(layout, "main", "children")
            )
        ] == ["name", field, "base"]
        assert nested_value(layout, "main", "title") == "Authored main"
        assert layout["tabs"] == [
            {"id": "notes", "title": "Authored details", "widgets": [], "rows": []}
        ]
        assert layout["taskFieldScopes"] == {"base": "all"}
        assert "secret" not in str(layout)
        assert "taskListTemplates" not in layout
        assert layout == await queries.get(ACTOR_ID, "Task", "detail", destination)

    asyncio.run(scenario())


@pytest.mark.parametrize("task_actions", [("read",), ("create",), ()])
def test_task_creation_requires_read_and_create(
    task_actions: tuple[RecordAction, ...],
) -> None:
    queries = queries_for(task_actions=task_actions)
    with pytest.raises(AccessDeniedError):
        asyncio.run(queries.for_task_creation(ACTOR_ID, "detail", "inbox"))


@pytest.mark.parametrize("destination", [f"list:{LIST_ID}", "crm:Project"])
def test_task_creation_requires_destination_read_access(destination: str) -> None:
    queries = queries_for(destination_readable=False)
    with pytest.raises(AccessDeniedError):
        asyncio.run(queries.for_task_creation(ACTOR_ID, "detail", destination))


def test_task_creation_rejects_an_inaccessible_list_record() -> None:
    queries = queries_for(list_visible=False)
    with pytest.raises(RecordNotFoundError):
        asyncio.run(queries.for_task_creation(ACTOR_ID, "detail", f"list:{LIST_ID}"))


@pytest.mark.parametrize("kind", ["list", "kanban", "unknown"])
def test_task_creation_rejects_non_card_layouts(kind: str) -> None:
    queries = queries_for()
    with pytest.raises(ValueValidationError):
        asyncio.run(queries.for_task_creation(ACTOR_ID, kind, "inbox"))


@pytest.mark.parametrize("destination", ["list:invalid", "board:invalid", "unknown"])
def test_task_creation_rejects_invalid_destinations(destination: str) -> None:
    queries = queries_for()
    with pytest.raises(ValueValidationError, match="Invalid task"):
        asyncio.run(queries.for_task_creation(ACTOR_ID, "detail", destination))


@pytest.mark.parametrize("destination", ["inbox", f"list:{LIST_ID}", "crm:Project"])
def test_http_task_destination_accepts_the_clients_detail_request(
    destination: str,
) -> None:
    async def scenario() -> None:
        async def authenticated[T](
            request: Request,
            operation: Callable[[UUID], Awaitable[T]],
            **options: object,
        ) -> T:
            del request, options
            return await operation(ACTOR_ID)

        boundary = MagicMock(spec=SessionHttpBoundary)
        boundary.execute = AsyncMock(side_effect=authenticated)
        services = MagicMock(spec=UIHttpServices)
        services.boundary = boundary
        services.layouts = queries_for()
        provider = Provider()
        provider.provide(lambda: services, scope=Scope.APP, provides=UIHttpServices)
        container = make_async_container(provider)
        app = FastAPI()
        app.include_router(router)
        install_error_handlers(app)
        setup_dishka(container, app)
        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://test"
            ) as client:
                response = await client.get(
                    "/api/layouts/Task/detail", params={"template": destination}
                )
            assert response.status_code == HTTPStatus.OK, response.text
            assert response.json()["kind"] == "detail"
            assert response.json()["main"]["children"]
        finally:
            await container.close()

    asyncio.run(scenario())
