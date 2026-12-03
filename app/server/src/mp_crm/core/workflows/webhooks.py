"""Bearer-authenticated external occurrences; only token hashes enter definitions."""

import hashlib
import hmac
from dataclasses import dataclass, field
from uuid import UUID

from pydantic import Field, JsonValue

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import blocked_at
from mp_crm.core.workflows.authority import require_publication_authority
from mp_crm.core.workflows.definition import WorkflowModel
from mp_crm.core.workflows.execution_models import WorkflowRun
from mp_crm.core.workflows.executions import validate_executable
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.run_starter import WorkflowRunStarter
from mp_crm.records.errors import fail_conflict, fail_value

MAX_KEY = 128
MIN_TOKEN = 32
MAX_TOKEN = 256


class WebhookSettings(WorkflowModel):
    actor_id: UUID = Field(alias="actorId")
    token_hash: str = Field(alias="tokenHash", pattern=r"^[a-f0-9]{64}$")


@dataclass(frozen=True)
class WorkflowWebhookPorts:
    uow: IUnitOfWork
    accounts: IAccountRepository
    repository: IWorkflowExecutionRepository
    starter: WorkflowRunStarter


@dataclass(frozen=True)
class WebhookRequest:
    token: str = field(repr=False)
    key: str
    body: dict[str, JsonValue]


class WorkflowWebhooks:
    def __init__(self, ports: WorkflowWebhookPorts) -> None:
        self._ports = ports

    async def invoke(self, workflow_id: UUID, request: WebhookRequest) -> WorkflowRun:
        if not MIN_TOKEN <= len(request.token) <= MAX_TOKEN:
            raise AccessDeniedError
        if (
            not 1 <= len(request.key) <= MAX_KEY
            or not request.key.isascii()
            or not request.key.isprintable()
        ):
            fail_value("Webhook requires a valid Idempotency-Key")

        async def operation() -> WorkflowRun:
            await self._ports.accounts.lock_administration()
            version = await self._ports.repository.published(workflow_id)
            trigger = version.definition.trigger
            if trigger.kind != "webhook" or not version.enabled:
                raise AccessDeniedError
            settings = WebhookSettings.model_validate(trigger.config.get("webhook"))
            token_hash = hashlib.sha256(request.token.encode()).hexdigest()
            if not hmac.compare_digest(token_hash, settings.token_hash):
                raise AccessDeniedError
            await require_publication_authority(
                self._ports.repository, version, settings.actor_id
            )
            actor = await self._ports.accounts.get(settings.actor_id)
            if (
                actor is None
                or actor.deleted_at is not None
                or blocked_at(actor) is not None
            ):
                raise AccessDeniedError
            fingerprint = hashlib.sha256(
                canonical_json(
                    {"workflowId": str(workflow_id), "body": request.body}
                ).encode()
            ).hexdigest()
            event_hash = hashlib.sha256(request.key.encode()).hexdigest()
            key = f"webhook:{workflow_id}:{event_hash}"
            replay = await self._ports.repository.replay(
                settings.actor_id, key, fingerprint
            )
            if replay is not None:
                if replay.request_hash != fingerprint:
                    fail_conflict("Webhook key was already used with another payload")
                return replay
            validate_executable(version.definition.graph)
            return await self._ports.starter.start(
                settings.actor_id,
                version,
                key,
                fingerprint,
                {"body": request.body, "eventId": request.key},
            )

        return await self._ports.uow.execute(operation)
