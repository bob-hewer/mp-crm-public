"""Optimistic revisions and layout source for one atomic schema publication."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from mp_crm.records.removals import NO_REMOVALS, SchemaRemovals

if TYPE_CHECKING:
    from collections.abc import Sequence
    from uuid import UUID

    from mp_crm.options.models import Catalog


@dataclass(frozen=True, slots=True)
class PublicationOptions:
    allow_migration: bool = True
    expected_revision: str | None = None
    expected_source_digest: str | None = None
    # None means that this publication does not own layouts and must preserve
    # the stored user resources. An explicit empty sequence is the only way to
    # reset every custom layout.
    layout_sources: Sequence[object] | None = None
    expected_layout_revision: str | None = None
    expected_layout_source_digest: str | None = None
    confirmed_field_ids: frozenset[UUID] = frozenset()
    removals: SchemaRemovals = NO_REMOVALS
    option_catalogs: tuple[Catalog, ...] | None = None
    # Set only by the version-owned contact upgrade; never exposed in HTTP input.
    contact_conversion_ids: frozenset[UUID] = frozenset()
