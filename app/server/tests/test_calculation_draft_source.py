"""Draft edges remain consistent in both directions during to-one reparenting."""

import asyncio
from datetime import UTC, datetime
from uuid import uuid4

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.draft_source import DraftCalculationSource
from mp_crm.calculations.engine import MAX_RECORDS
from mp_crm.calculations.paths import resolve_path
from mp_crm.records.definitions import parse_definition
from mp_crm.records.models import RecordResult
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import RelationReplacement
from tests.test_calculations_metadata import MemorySource, relation_documents


def test_reparent_overlay_replaces_inverse_to_one_and_removes_old_membership() -> None:
    catalogue = CalculationCatalogue(
        [parse_definition(doc) for doc in relation_documents()]
    )
    root = RecordReference("CalcProject", uuid4())
    previous = RecordReference("CalcProject", uuid4())
    child = RecordReference("CalcItem", uuid4())
    now = datetime.now(UTC)
    draft = RecordResult(root.object_key, root.record_id, 1, now, now, None, {})
    relation = catalogue.relations.endpoint("CalcProject", "items")
    change = RelationReplacement(
        RelationEndpoint(relation, root, reverse=True), (child,)
    )
    stored = MemorySource(
        {}, {(child, "project"): (previous,), (previous, "items"): (child,)}
    )
    overlay = DraftCalculationSource(stored, draft, (change,))
    forward = resolve_path(
        catalogue.objects, catalogue.relations, "CalcItem", "project.name"
    ).steps[0]
    reverse = resolve_path(
        catalogue.objects, catalogue.relations, "CalcProject", "items.name"
    ).steps[0]

    async def scenario() -> None:
        rows = await overlay.records_by_reference((root, child, previous, root))
        assert rows == {root: draft, child: None, previous: None}
        assert stored.batches == [(child, previous)]
        assert await overlay.related(child, forward) == (root,)
        assert await overlay.related(root, reverse) == (child,)
        assert await overlay.related(previous, reverse) == ()
        assert await stored.related(child, forward) == (previous,)
        assert await stored.related(previous, reverse) == (child,)

    asyncio.run(scenario())


def test_draft_cannot_turn_truncated_membership_into_complete_coverage() -> None:
    catalogue = CalculationCatalogue(
        [parse_definition(doc) for doc in relation_documents()]
    )
    parent = RecordReference("CalcProject", uuid4())
    children = tuple(RecordReference("CalcItem", uuid4()) for _ in range(1001))
    child = children[0]
    now = datetime.now(UTC)
    draft = RecordResult(child.object_key, child.record_id, 1, now, now, None, {})
    relation = catalogue.relations.endpoint("CalcItem", "project")
    change = RelationReplacement(RelationEndpoint(relation, child), ())
    stored = MemorySource({}, {(parent, "items"): children})
    overlay = DraftCalculationSource(stored, draft, (change,))
    step = resolve_path(
        catalogue.objects, catalogue.relations, "CalcProject", "items.name"
    ).steps[0]

    async def scenario() -> None:
        assert len((await overlay.related_many((parent,), step))[parent]) > MAX_RECORDS

    asyncio.run(scenario())


def test_new_parent_and_two_children_are_visible_in_both_directions() -> None:
    catalogue = CalculationCatalogue(
        [parse_definition(doc) for doc in relation_documents()]
    )
    now = datetime.now(UTC)
    parent = RecordResult("CalcProject", uuid4(), 1, now, now, None, {"name": "Draft"})
    children = tuple(
        RecordResult("CalcItem", uuid4(), 1, now, now, None, {"name": name})
        for name in ("First", "Second")
    )
    parent_ref = RecordReference(parent.object_key, parent.id)
    child_refs = tuple(RecordReference(row.object_key, row.id) for row in children)
    relation = catalogue.relations.endpoint("CalcItem", "project")
    changes = tuple(
        RelationReplacement(RelationEndpoint(relation, ref), (parent_ref,))
        for ref in child_refs
    )
    overlay = DraftCalculationSource(MemorySource({}, {}), parent, changes, children)
    forward = resolve_path(
        catalogue.objects, catalogue.relations, "CalcItem", "project.name"
    ).steps[0]
    reverse = resolve_path(
        catalogue.objects, catalogue.relations, "CalcProject", "items.name"
    ).steps[0]

    async def scenario() -> None:
        assert set(await overlay.related(parent_ref, reverse)) == set(child_refs)
        assert await overlay.related_many(child_refs, forward) == dict.fromkeys(
            child_refs, (parent_ref,)
        )
        assert await overlay.records_by_reference(child_refs) == dict(
            zip(child_refs, children, strict=True)
        )

    asyncio.run(scenario())
