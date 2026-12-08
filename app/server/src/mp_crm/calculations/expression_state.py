"""Per-record values retained across expression evaluations."""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass
from functools import lru_cache
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from mp_crm.calculations.expression_template import ExpressionTemplate

type SavedWitnesses = tuple[tuple[str, str, str | None], ...]
type RelationEdges = tuple[tuple[str, str, str, tuple[str, ...]], ...]


@dataclass(frozen=True, slots=True)
class ExpressionCopy:
    path: str
    mode: str
    fingerprint: str
    value: str
    witnesses: SavedWitnesses
    edges: RelationEdges | None = None


@dataclass(frozen=True, slots=True)
class ExpressionState:
    revision: str
    number: int | None
    copies: dict[str, ExpressionCopy]
    witnesses: SavedWitnesses
    retype_pending: bool = False


@lru_cache(maxsize=256)
def template_revision(template: ExpressionTemplate) -> str:
    document = asdict(template)
    if template.source is None:
        document.pop("source")
    canonical = json.dumps(document, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()
