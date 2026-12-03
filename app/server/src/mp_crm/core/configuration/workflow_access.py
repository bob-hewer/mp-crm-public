"""Apply the workflow authoring capabilities to portable settings operations."""

from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.identity.errors import IdentityAccessDeniedError

SECTIONS = {"workflows": "automations", "workflowActions": "actions"}
DIRECTORIES = {"workflows": "automations", "workflow-actions": "actions"}


async def visible_payload(
    auth: AdministrativeAuthorization, actor: UUID, payload: dict[str, object]
) -> dict[str, object]:
    result = payload.copy()
    for section, capability in SECTIONS.items():
        if result.get(section):
            try:
                await auth.require(actor, capability, "read")
            except IdentityAccessDeniedError:
                result[section] = []
    return result


async def authorize_payload(
    auth: AdministrativeAuthorization,
    actor: UUID,
    current: dict[str, object],
    raw: object,
    *,
    redacted: bool,
) -> object:
    if not is_string_object(raw):
        return raw
    candidate = raw.copy()
    for section, capability in SECTIONS.items():
        previous = current.get(section, [])
        submitted = candidate.get(section, [])
        if not previous and not submitted:
            continue
        try:
            await auth.require(actor, capability, "read")
        except IdentityAccessDeniedError:
            if redacted and not submitted:
                candidate[section] = previous
                continue
            if redacted or previous != submitted:
                raise
            continue
        if previous == submitted:
            continue
        await _authorize_changes(auth, actor, capability, previous, submitted)
    return candidate


async def _authorize_changes(
    auth: AdministrativeAuthorization,
    actor: UUID,
    capability: str,
    previous: object,
    submitted: object,
) -> None:
    if not is_object_array(previous) or not is_object_array(submitted):
        msg = "Expected workflow authoring documents"
        raise ConfigurationInvalidError(msg)
    before = {str(item["id"]): item for item in previous if is_string_object(item)}
    after = {str(item.get("id")): item for item in submitted if is_string_object(item)}
    if before.keys() - after.keys():
        msg = "Configuration cannot remove an authored workflow or action"
        raise ConfigurationInvalidError(msg)
    for identity, document in after.items():
        if before.get(identity) != document:
            await auth.require(
                actor, capability, "update" if identity in before else "create"
            )
