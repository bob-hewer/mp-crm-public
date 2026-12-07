"""Project layouts using the same object/field decision as record metadata."""

from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.presentation.card_layouts import CARD_LAYOUT_FORMAT_VERSION
from mp_crm.presentation.coloring import ColoringSpec, parse_coloring
from mp_crm.presentation.i_layout_repository import ILayoutRepository
from mp_crm.presentation.layouts import (
    LayoutDocument,
    default_layout,
    parse_layout,
    project_layout,
)
from mp_crm.presentation.widget_migration import migrate_record_layout
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import readable_fields


class LayoutQueries:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        repository: ILayoutRepository,
        scope: RecordScope,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._repository = repository
        self._scope = scope

    async def for_task_creation(
        self, actor_id: UUID, kind: str, template: str
    ) -> dict[str, object]:
        """Authorize the destination and project the shared record detail document."""
        if kind not in {"detail", "create", "mobile_create"}:
            fail_value("Task destinations require the record detail layout")

        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(
                actor_id, "Task", reference=True
            )
            decision.require("read")
            decision.require("create")
            if template.startswith("list:"):
                try:
                    list_id = UUID(template.removeprefix("list:"))
                except ValueError:
                    fail_value("Invalid task list destination")
                destination = await self._authorization.resolve(actor_id, "TaskList")
                await self._scope.require_many(destination, (list_id,))
                return await self.for_decision(decision, "detail", f"list:{list_id}")
            if template.startswith("crm:"):
                destination = await self._authorization.resolve(
                    actor_id, template.removeprefix("crm:")
                )
                destination.require("read")
            elif template != "inbox":
                fail_value("Invalid task layout destination")
            return await self.for_decision(decision, "detail", template)

        return await self._uow.execute(operation, read=True)

    async def get(
        self, actor_id: UUID, object_key: str, kind: str, template: str | None = None
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(
                actor_id, object_key, reference=True
            )
            return await self.for_decision(decision, kind, template)

        return await self._uow.execute(operation, read=True)

    async def table_coloring(
        self, decision: RecordDecision, legacy: ColoringSpec | None
    ) -> ColoringSpec | None:
        document = await self._repository.source(decision.definition.id, "list")
        if document is not None:
            source = document.payload()
            if "tableColoring" in source:
                return parse_coloring(
                    source["tableColoring"], readable_fields(decision.definition)
                )
        return legacy

    async def for_decision(
        self, decision: RecordDecision, kind: str, template: str | None = None
    ) -> dict[str, object]:
        """Project within a caller's read operation and publication fence."""
        decision.require("read")
        if kind in {"create", "mobile_create"}:
            decision.require("create")
        prepared = await self._repository.prepared(decision.definition.id, kind)
        if prepared is not None:
            return project_layout(prepared, decision, template)
        if kind in {
            "detail",
            "compact",
            "create",
            "mobile_create",
            "mobile_detail",
        }:
            detail = await self._repository.get(decision.definition.id, "detail")
            if detail is None:
                detail = default_layout(decision.definition, "detail")
            sources: list[LayoutDocument] = []
            if detail.payload().get("formatVersion") != CARD_LAYOUT_FORMAT_VERSION:
                for legacy_kind in (
                    "create",
                    "detail",
                    "compact",
                    "mobile_create",
                    "mobile_detail",
                ):
                    source = await self._repository.get(
                        decision.definition.id, legacy_kind
                    )
                    if source is not None:
                        sources.append(source)
            document = migrate_record_layout(detail, sources, decision.definition)
            return project_layout(document, decision, template)
        document = await self._repository.get(decision.definition.id, kind)
        if document is None:
            document = default_layout(decision.definition, kind)
        else:
            document = parse_layout(document.payload(), decision.definition)
        return project_layout(document, decision, template)
