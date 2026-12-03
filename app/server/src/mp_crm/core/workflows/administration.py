"""Workflow authoring boundary; published definitions are immutable snapshots."""

import re
from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.i_source_archive import ISourceArchive
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.definition_codec import encode_definition
from mp_crm.core.workflows.i_repository import IWorkflowRepository
from mp_crm.core.workflows.publication import WorkflowPublication
from mp_crm.records.errors import fail_conflict, fail_value

MAX_NAME_LENGTH = 120


class WorkflowAdministration:
    def __init__(  # noqa: PLR0913 - explicit authoring collaborators
        self,
        uow: IUnitOfWork,
        authorization: AdministrativeAuthorization,
        repository: IWorkflowRepository,
        recorder: IChangeRecorder,
        publication: WorkflowPublication,
        configuration: IConfigurationRepository,
        sources: ISourceArchive,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._repository = repository
        self._recorder = recorder
        self._publication = publication
        self._configuration = configuration
        self._sources = sources

    async def list_actions(self, actor_id: UUID) -> tuple[dict[str, object], ...]:
        async def operation() -> tuple[dict[str, object], ...]:
            await self._authorization.require(actor_id, "actions", "read")
            return await self._repository.list_actions()

        return await self._uow.execute(operation, read=True)

    async def save_action(
        self, actor_id: UUID, action_id: UUID, revision: int, action: Action
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorization.require(
                actor_id, "actions", "create" if revision == 0 else "update"
            )
            with actor_context(actor_id):
                current = await self._configuration.edit_baseline()
                result = await self._repository.save_action(
                    action_id, revision, action.model_dump_json()
                )
                await self._configuration.save_authored_resource(
                    current,
                    self._sources,
                    "workflowActions",
                    {"id": str(action_id), "definition": result["definition"]},
                )
                self._recorder.action(
                    "workflow.action_saved",
                    "WorkflowAction",
                    action_id,
                    {"revision": result["revision"]},
                )
                return result

        return await self._uow.execute(operation)

    async def list(self, actor_id: UUID) -> tuple[dict[str, object], ...]:
        async def operation() -> tuple[dict[str, object], ...]:
            await self._authorization.require(actor_id, "automations", "read")
            return await self._repository.list()

        return await self._uow.execute(operation, read=True)

    async def get(self, actor_id: UUID, workflow_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorization.require(actor_id, "automations", "read")
            return await self._repository.get(workflow_id)

        return await self._uow.execute(operation, read=True)

    async def save(
        self,
        actor_id: UUID,
        workflow_id: UUID,
        expected_revision: int,
        name: str,
        draft: dict[str, object],
    ) -> dict[str, object]:
        if expected_revision < 0 or not 1 <= len(name.strip()) <= MAX_NAME_LENGTH:
            fail_value("Invalid workflow name or revision")
        encoded = encode_definition(draft)

        async def operation() -> dict[str, object]:
            await self._authorization.require(
                actor_id,
                "automations",
                "create" if expected_revision == 0 else "update",
            )
            with actor_context(actor_id):
                saved_name, saved_draft = name, encoded
                if expected_revision == 0 and re.fullmatch(r"Untitled-[0-9]+", name):
                    saved_name = await self._repository.next_default_name()
                    saved_draft = encode_definition({**draft, "name": saved_name})
                current = await self._configuration.edit_baseline()
                result = await self._repository.save(
                    workflow_id, expected_revision, saved_name, saved_draft
                )
                await self._configuration.save_authored_resource(
                    current,
                    self._sources,
                    "workflows",
                    {
                        "id": str(workflow_id),
                        "name": result["name"],
                        "draft": result["draft"],
                    },
                )
                self._recorder.action(
                    "workflow.draft_saved",
                    "Workflow",
                    workflow_id,
                    {"revision": result["revision"]},
                )
                return result

        return await self._uow.execute(operation)

    async def publish(
        self, actor_id: UUID, workflow_id: UUID, expected_revision: int
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorization.require(actor_id, "automations", "update")
            with actor_context(actor_id):
                draft = await self._repository.get(workflow_id)
                if draft["revision"] != expected_revision:
                    fail_conflict("Workflow was changed; reload before publishing")
                definition = await self._publication.resolve(actor_id, draft["draft"])
                await self._authorization.require(actor_id, "triggers", "update")
                if definition.trigger.kind == "webhook":
                    await self._authorization.require(actor_id, "webhooks", "update")
                encoded = encode_definition(definition.model_dump(mode="json"))
                result = await self._repository.publish(
                    workflow_id, expected_revision, encoded, definition.checksum()
                )
                await self._publication.install(
                    await self._repository.published(workflow_id)
                )
                self._recorder.action(
                    "workflow.published",
                    "Workflow",
                    workflow_id,
                    {"versionId": result["publishedVersionId"]},
                )
                return result

        return await self._uow.execute(operation)

    async def set_active(
        self, actor_id: UUID, workflow_id: UUID, expected_revision: int, *, active: bool
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorization.require(actor_id, "automations", "update")
            await self._authorization.require(actor_id, "triggers", "update")
            with actor_context(actor_id):
                current = await self._repository.get(workflow_id)
                if current["revision"] != expected_revision:
                    fail_conflict(
                        "Workflow was changed; reload before changing its activation"
                    )
                version = await self._repository.published(workflow_id)
                if version.definition.trigger.kind == "webhook":
                    await self._authorization.require(actor_id, "webhooks", "update")
                if current["active"] == active:
                    return current
                if active:
                    await self._publication.validate_activation(actor_id, version)
                result = await self._repository.set_active(
                    workflow_id, expected_revision, active=active
                )
                if active:
                    await self._publication.install(
                        await self._repository.published(workflow_id)
                    )
                self._recorder.action(
                    "workflow.activation_changed",
                    "Workflow",
                    workflow_id,
                    {"active": active, "revision": result["revision"]},
                )
                return result

        return await self._uow.execute(operation)
