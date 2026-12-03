"""Workflow snapshots use canonical forward/inverse identity shapes and trash ACL."""

import asyncio
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import PolicyState
from mp_crm.core.access.relation_values import AuthorizedRelationValues
from mp_crm.core.workflows.reference_types import field_type
from mp_crm.core.workflows.value_types import ValueType
from mp_crm.records.errors import RecordNotFoundError
from mp_crm.records.models import FieldDefinition, ObjectDefinition
from mp_crm.records.reader import RecordReader
from mp_crm.records.selection import RecordSelection
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import (
    RecordReference,
    RelationEndpoint,
    RelationSpec,
    RelationTargetEndpoint,
)
from mp_crm.relations.replacements import replacement_from_value


def service(
    *, reverse: bool = False
) -> tuple[AuthorizedRelationValues, Mock, RecordDecision]:
    def definition(key: str, field: str, kind: str) -> ObjectDefinition:
        return ObjectDefinition(
            uuid4(),
            key,
            "name",
            (
                FieldDefinition(
                    uuid4(),
                    "name",
                    "short_text",
                    required=False,
                    has_default=False,
                    default=None,
                ),
                FieldDefinition(
                    uuid4(),
                    field,
                    kind,
                    required=False,
                    has_default=False,
                    default=None,
                ),
            ),
            "{}",
        )

    source = definition("Source", "link", "relation")
    source = ObjectDefinition(
        source.id,
        source.key,
        source.title_field,
        source.fields,
        source.snapshot,
        relations=(
            RelationSpec(
                "link",
                "polymorphic_to_one",
                "link",
                allowed_targets=("Target", "Other"),
                target_endpoints=(
                    RelationTargetEndpoint("Target", "backlinks", "backlinks"),
                ),
            ),
        ),
    )
    target = definition("Target", "backlinks", "relation_many")
    other = ObjectDefinition(
        uuid4(),
        "Other",
        "name",
        (
            FieldDefinition(
                uuid4(),
                "name",
                "short_text",
                required=False,
                has_default=False,
                default=None,
            ),
        ),
        "{}",
    )
    graph = RelationGraph((source, target, other))
    anchor = target if reverse else source
    authorization = Mock(spec=RecordAuthorization)
    decision = RecordDecision(
        anchor, PolicyState(0, ()), administrator=True, graph=graph
    )
    authorization.resolve = AsyncMock(return_value=decision)
    reader = Mock(spec=RecordReader)
    reader.identities = AsyncMock(return_value=())

    async def visible(
        _key: str,
        identities: tuple[UUID, ...],
        selection: RecordSelection,
        *,
        include_archived: bool = False,
    ) -> set[UUID]:
        if selection.trashed_only and not include_archived:
            return set()
        return set(identities)

    reader.visible_ids = AsyncMock(side_effect=visible)
    return AuthorizedRelationValues(authorization, reader), reader, decision


def test_inverse_polymorphic_output_round_trips_through_canonical_replacement() -> None:
    relations, reader, decision = service(reverse=True)
    source_id = uuid4()
    reader.identities.return_value = (source_id,)
    anchor = RecordReference("Target", uuid4())
    value = asyncio.run(
        relations.field_value(uuid4(), anchor.object_key, anchor.record_id, "backlinks")
    )
    assert value == [str(source_id)]
    assert field_type(decision, "backlinks") == ValueType(
        "relation", ("Source",), many=True
    )
    assert decision.graph is not None
    endpoint = RelationEndpoint(
        decision.graph.endpoint("Target", "backlinks"), anchor, reverse=True
    )
    assert replacement_from_value(endpoint, value).targets == (
        RecordReference("Source", source_id),
    )


def test_soft_delete_snapshot_authorizes_trashed_anchor_before_reading_edges() -> None:
    relations, reader, _decision = service()
    target = uuid4()
    reader.identities.side_effect = [(target,), ()]
    actor, anchor = uuid4(), uuid4()
    assert asyncio.run(
        relations.field_value(actor, "Source", anchor, "link", trash=True)
    ) == {"objectKey": "Target", "recordId": str(target)}
    selected = reader.visible_ids.await_args
    assert selected is not None
    assert selected.args[0:2] == ("Source", (anchor,))
    assert selected.args[2].trashed_only is True
    assert selected.kwargs == {"include_archived": True}


def test_trashed_anchor_access_denial_prevents_identity_lookup() -> None:
    relations, reader, _decision = service()
    reader.visible_ids.side_effect = None
    reader.visible_ids.return_value = set()
    with pytest.raises(RecordNotFoundError):
        asyncio.run(
            relations.field_value(uuid4(), "Source", uuid4(), "link", trash=True)
        )
    reader.identities.assert_not_awaited()
