"""Administratively bind a single authorized contact to an identity record."""

from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.resource_calendar import ResourceCalendar
from mp_crm.records.errors import fail_not_found
from mp_crm.records.resource_booking import ContactLink, account_contact_write
from mp_crm.records.serialization import record_payload
from mp_crm.relations.commands import RelationMutation
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.writer import RelationPlan, RelationWriter


class UserContact:
    def __init__(
        self,
        admin: AdministrativeAuthorization,
        calendar: ResourceCalendar,
        relations: RelationWriter,
    ) -> None:
        self.admin, self.calendar, self.relations = admin, calendar, relations

    async def contact(
        self, actor: UUID, user: UUID, change: ContactLink | None = None
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self.admin.require(actor, "users", "update" if change else "read")
            row = await self.calendar.store.record("User", user)
            if row is None:
                fail_not_found("User was not found")
            decision = await self.calendar.auth.resolve(actor, "User", reference=True)
            if change is None:
                contact = await self.calendar.store.linked("User", "contact", user)
                if contact and not await self.calendar.visible(
                    actor, "Contact", {contact}
                ):
                    raise AccessDeniedError
                return {
                    "contactId": str(contact) if contact else None,
                    "expectedVersion": row.version,
                    "modelRevision": decision.model_revision,
                }
            require_model_revision(decision, change.model_revision)
            endpoint = RelationEndpoint(
                (await self.calendar.store.graph()).get("User", "contact"),
                RecordReference("User", user),
            )
            target = (
                RecordReference("Contact", change.contact_id)
                if change.contact_id
                else None
            )

            async def guard(plan: RelationPlan) -> None:
                ids = {r.record_id for r in (*plan.added, *plan.removed)}
                if ids != await self.calendar.visible(actor, "Contact", ids):
                    raise AccessDeniedError

            with account_contact_write():
                updated = await self.relations.execute(
                    RelationMutation(
                        endpoint, change.expected_version, "set", target, actor_id=actor
                    ),
                    guard,
                )
            return record_payload(decision.public_record(updated.anchor))

        return await self.calendar.uow.execute(operation, read=change is None)
