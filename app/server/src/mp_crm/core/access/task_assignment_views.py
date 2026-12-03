"""Acknowledge the current assignment after its Task card was displayed."""

from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_requests import RecordVersionChange
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.relations.repository import RelationRepository


class TaskAssignmentViews:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        relations: RelationRepository,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._scope = scope
        self._relations = relations

    async def seen(
        self, actor: UUID, task_id: UUID, command: RecordVersionChange
    ) -> bool:
        async def operation() -> bool:
            decision = await self._authorization.resolve(actor, "Task")
            require_model_revision(decision, command.model_revision)
            record = await self._scope.require(decision, task_id, "read", lock=True)
            if record.version != command.expected_version:
                return False
            relation = (await self._relations.graph()).get("Task", "assignee")
            return await self._relations.mark_task_assignment_seen(
                relation, task_id, actor
            )

        return await self._uow.execute(operation)
