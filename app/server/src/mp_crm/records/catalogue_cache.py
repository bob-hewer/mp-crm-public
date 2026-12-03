"""Bounded immutable compiled snapshots shared by operations of one publication."""

from collections import OrderedDict

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.records.immutable_values import freeze_native
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.schema_plan import identity_digest, source_digest

MAX_CATALOGUES = 4
MAX_CACHED_FIELDS = 4096
MAX_SOURCE_BYTES = 2 * 1024 * 1024


def freeze_catalogue(catalogue: CalculationCatalogue) -> CalculationCatalogue:
    """Seal a private compiled copy once; subsequent operation bindings are O(1)."""
    if catalogue.sealed:
        return catalogue
    return CalculationCatalogue.from_prepared(
        freeze_native(catalogue.prepared()), immutable=True
    )


class CatalogueCache:
    """Keep no session, transaction, SQL descriptor or caller-owned mutable value."""

    def __init__(self) -> None:
        self._entries: OrderedDict[AppliedPublicationStamp, CalculationCatalogue] = (
            OrderedDict()
        )

    def get(self, stamp: AppliedPublicationStamp) -> CalculationCatalogue | None:
        entry = self._entries.get(stamp)
        if entry is None:
            return None
        self._entries.move_to_end(stamp)
        return entry

    def put(
        self, stamp: AppliedPublicationStamp, catalogue: CalculationCatalogue
    ) -> None:
        definitions = catalogue.definitions
        if (
            sum(len(item.fields) for item in definitions) > MAX_CACHED_FIELDS
            or sum(len(item.snapshot.encode()) for item in definitions)
            > MAX_SOURCE_BYTES
            or source_digest(definitions) != stamp.source_revision
            or identity_digest(definitions) != stamp.identity_revision
        ):
            return
        self._entries[stamp] = freeze_catalogue(catalogue)
        self._entries.move_to_end(stamp)
        while len(self._entries) > MAX_CATALOGUES:
            self._entries.popitem(last=False)
