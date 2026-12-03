"""Operation-local metadata identity established by a validated publication."""

from collections.abc import Generator
from contextlib import contextmanager
from contextvars import ContextVar

from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.records.models import AppliedPublicationStamp

_REQUIRED: ContextVar[AppliedPublicationStamp | None] = ContextVar(
    "mp_crm_required_metadata_publication", default=None
)


class MetadataPublicationChangedError(ConfigurationUnavailableError):
    """The operation must restart with a newly published authentication context."""


@contextmanager
def metadata_publication_scope(stamp: AppliedPublicationStamp) -> Generator[None]:
    """Pin metadata to the dependency of an already validated auth publication."""
    token = _REQUIRED.set(stamp)
    try:
        yield
    finally:
        _REQUIRED.reset(token)


def required_metadata_stamp() -> AppliedPublicationStamp | None:
    return _REQUIRED.get()
