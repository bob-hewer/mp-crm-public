"""Transport dependency bundles; application behavior remains in core/access."""

from dataclasses import dataclass

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.role_policies import RolePolicies


@dataclass(frozen=True)
class AccessHttpServices:
    boundary: SessionHttpBoundary
    catalogue: AccessCatalogue
    bindings: AccessBindings
    policies: RolePolicies
