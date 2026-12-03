"""Public HTTP record adapters have access only to authorized application services."""

from dataclasses import dataclass

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries


@dataclass(frozen=True)
class RecordHttpServices:
    boundary: SessionHttpBoundary
    queries: AuthorizedRecordQueries
    commands: AuthorizedRecordCommands
