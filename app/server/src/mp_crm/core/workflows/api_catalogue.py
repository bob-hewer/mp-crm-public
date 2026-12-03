"""Published API actions projected through current object access."""

from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository


class WorkflowApiCatalogue:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        repository: IWorkflowExecutionRepository,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._repository = repository

    async def get(
        self, actor_id: UUID, object_keys: tuple[str, ...]
    ) -> tuple[dict[str, object], ...]:
        async def operation() -> tuple[dict[str, object], ...]:
            result: list[dict[str, object]] = []
            for key in object_keys:
                decision = await self._authorization.resolve(actor_id, key)
                decision.require("read")
                for version in await self._repository.published_matching(
                    key, ("action",)
                ):
                    trigger = version.definition.trigger
                    if not version.enabled or "action" not in trigger.config:
                        continue
                    action = Action.model_validate(trigger.config["action"])
                    if action.mode == "button":
                        continue
                    maximum = (
                        0
                        if action.scope == "object"
                        else 1
                        if action.scope == "record"
                        else 500
                    )
                    path = f"/api/workflow-actions/{version.workflow_id}/invoke"
                    result.append(
                        {
                            "id": str(version.workflow_id),
                            "name": action.key,
                            "label": action.label,
                            "objectKey": key,
                            "scope": action.scope,
                            "path": path,
                            "mode": "recordAction",
                            "inputSchema": {
                                "type": "object",
                                "properties": {
                                    "recordIds": {
                                        "type": "array",
                                        "items": {"type": "string", "format": "uuid"},
                                        "uniqueItems": True,
                                        "minItems": 0
                                        if action.scope == "object"
                                        else 1,
                                        "maxItems": maximum,
                                    }
                                },
                                "required": []
                                if action.scope == "object"
                                else ["recordIds"],
                                "additionalProperties": False,
                            },
                        }
                    )
            return tuple(
                sorted(
                    result, key=lambda item: (str(item["objectKey"]), str(item["name"]))
                )
            )

        return await self._uow.execute(operation, read=True)
