"""Internal cache address proof for source content and applied UUID identities."""

from collections.abc import Sequence
from dataclasses import dataclass, field

from mp_crm.records.models import ObjectDefinition
from mp_crm.records.schema_plan import identity_digest, source_digest


@dataclass(frozen=True, slots=True)
class AppliedDomain:
    """Prepared from authoritative metadata, never from a cache payload.

    Source snapshots omit generated UUIDs. Both revisions are therefore needed
    before a cached field set or applied snapshot can be considered a candidate.
    Holding definitions here does not load metadata or provide a shared registry.
    """

    source_revision: str
    identity_revision: str
    definitions: tuple[ObjectDefinition, ...] = field(repr=False)


def applied_domain(definitions: Sequence[ObjectDefinition]) -> AppliedDomain:
    """Use the existing source digest and additionally bind the applied IDs."""
    ordered = tuple(sorted(definitions, key=lambda item: item.key))
    identities = identity_digest(ordered)
    return AppliedDomain(
        source_digest(ordered),
        identities,
        ordered,
    )
