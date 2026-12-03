"""Data ACL fixtures for a role with access to the CRM workspace."""

from mp_crm.core.access.models import Permission, PolicyState


def crm_policy(
    revision: int,
    permissions: tuple[Permission, ...],
    roles: tuple[tuple[Permission, ...], ...] = (),
) -> PolicyState:
    return PolicyState(
        revision, (*permissions, Permission("$admin.crm", "read", "all")), roles
    )
