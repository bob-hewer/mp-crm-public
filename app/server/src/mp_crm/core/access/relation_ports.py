"""Typed collaborators used by the AuthorizedRelations application service."""

from dataclasses import dataclass

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.relation_values import AuthorizedRelationValues
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.relations.writer import RelationWriter


@dataclass(frozen=True, slots=True)
class RelationPorts:
    uow: IUnitOfWork
    authorization: RecordAuthorization
    scope: RecordScope
    repository: RelationRepository
    writer: RelationWriter
    queries: AuthorizedRecordQueries
    values: AuthorizedRelationValues
