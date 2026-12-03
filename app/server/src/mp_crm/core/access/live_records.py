"""Project cache invalidations without disclosing restricted record identities."""

from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.presentation.live_updates import RecordScopes
from mp_crm.presentation.entity_ui import task_context_enabled
from mp_crm.records.errors import ObjectNotFoundError


class AuthorizedLiveRecords:
    def __init__(self, authorization: RecordAuthorization) -> None:
        self._authorization = authorization

    async def presentation_resources(
        self, actor: UUID, resources: tuple[str, ...]
    ) -> list[str]:
        """Only report object resources the actor can retrieve after publication."""
        readable: dict[str, set[str]] = {}
        result: list[str] = []
        for path in resources:
            parts = path.split("/")
            if parts[0] == "objects":
                owner = parts[1]
                if owner not in readable:
                    actions = set[str]()
                    try:
                        decision = await self._authorization.resolve(
                            actor, owner, reference=True
                        )
                        decision.require("read")
                        actions.add("read")
                        decision.require("create")
                        actions.add("create")
                    except (AccessDeniedError, ObjectNotFoundError):
                        pass
                    readable[owner] = actions
                action = (
                    "create"
                    if parts[2:]
                    in (["layouts", "create.json"], ["layouts", "mobile_create.json"])
                    else "read"
                )
                if action not in readable[owner]:
                    continue
            result.append(path)
        return result

    async def project(self, actor: UUID, scopes: RecordScopes) -> RecordScopes:
        result: RecordScopes = {}
        refresh_tasks = "TaskList" in scopes
        for key, ids in scopes.items():
            try:
                decision = await self._authorization.resolve(actor, key)
                refresh_tasks = refresh_tasks or task_context_enabled(
                    decision.definition
                )
                decision.require("read")
            except (AccessDeniedError, ObjectNotFoundError):
                continue
            # Own/group access must not reveal identities of other users' rows.
            # In that case refresh this object's authorized projections as a whole.
            result[key] = (
                ids
                if decision.scope("read") == "all"
                and decision.selection().privacy is None
                else None
            )
        if refresh_tasks:
            # List access and CRM target lifecycle both affect workspace membership.
            try:
                task = await self._authorization.resolve(actor, "Task")
                task.require("read")
            except (AccessDeniedError, ObjectNotFoundError):
                pass
            else:
                result["Task"] = None
        return result
