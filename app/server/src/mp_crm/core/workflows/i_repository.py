from typing import Protocol
from uuid import UUID

from mp_crm.core.workflows.execution_models import PublishedWorkflow


class IWorkflowRepository(Protocol):
    async def next_default_name(self) -> str: ...

    async def list(self) -> tuple[dict[str, object], ...]: ...

    async def get(self, workflow_id: UUID) -> dict[str, object]: ...

    async def published(self, workflow_id: UUID) -> PublishedWorkflow: ...

    async def set_active(
        self, workflow_id: UUID, expected_revision: int, *, active: bool
    ) -> dict[str, object]: ...

    async def save(
        self, workflow_id: UUID, expected_revision: int, name: str, draft_json: str
    ) -> dict[str, object]: ...

    async def publish(
        self,
        workflow_id: UUID,
        expected_revision: int,
        definition_json: str,
        checksum: str,
    ) -> dict[str, object]: ...

    async def list_actions(self) -> tuple[dict[str, object], ...]: ...

    async def get_action(self, action_id: UUID) -> dict[str, object]: ...

    async def save_action(
        self, action_id: UUID, revision: int, definition_json: str
    ) -> dict[str, object]: ...
