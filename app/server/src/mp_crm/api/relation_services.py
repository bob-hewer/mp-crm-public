"""HTTP composition, with no SQL or authorization rules in route functions."""

from dataclasses import dataclass

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.relations import AuthorizedRelations


@dataclass(frozen=True)
class RelationHttpServices:
    boundary: SessionHttpBoundary
    relations: AuthorizedRelations
