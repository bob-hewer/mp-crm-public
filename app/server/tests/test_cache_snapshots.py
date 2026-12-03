"""Inactive cache candidates bind actual authority inputs, never execute grants."""

from dataclasses import replace
from uuid import UUID, uuid4

import pytest

from mp_crm.core.access.access_plan import FieldAccessPlan, compile_access_plan
from mp_crm.core.access.effective_acl import merge_effective_acl
from mp_crm.core.access.models import Permission
from mp_crm.core.cache.access_plan_snapshot import (
    AccessPlanCacheContext,
    AccessPlanWireSnapshot,
    FieldSetSnapshot,
    access_plan_snapshot_key,
    decode_access_plan_snapshot,
    encode_access_plan_snapshot,
)
from mp_crm.core.cache.applied_domain import AppliedDomain, applied_domain
from mp_crm.core.cache.metadata_snapshot import (
    MetadataWireSnapshot,
    decode_metadata_snapshot,
    encode_metadata_snapshot,
    metadata_snapshot_key,
)
from mp_crm.records.definitions import parse_definition
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.models import AppliedPublicationStamp, ObjectDefinition
from mp_crm.records.schema_plan import source_digest
from mp_crm.relations.graph import RelationGraph
from tests.workspace_access_support import crm_policy


def _definition(count: int = 10) -> ObjectDefinition:
    return parse_definition(
        {
            "formatVersion": 2,
            "key": "CacheExample",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                **{
                    f"field{index}": {"type": "short_text"} for index in range(1, count)
                },
            },
        }
    )


def _stamp(domain: AppliedDomain, generation: int = 1) -> AppliedPublicationStamp:
    return AppliedPublicationStamp(
        generation, domain.source_revision, domain.identity_revision
    )


def _context(definition: ObjectDefinition, allowed: int = 10) -> AccessPlanCacheContext:
    rules = (
        Permission(definition.key, "read", "all"),
        Permission(definition.key, "update", "all"),
        Permission(definition.key, "create", "all"),
        *(
            Permission(definition.key, action, "denied", item.key)
            for item in definition.fields[allowed:]
            for action in ("read", "update")
        ),
    )
    return AccessPlanCacheContext(
        uuid4(),
        crm_policy(42, rules, (rules,)),
        applied_domain((definition,)),
        administrator=False,
    )


def _payload(context: AccessPlanCacheContext) -> bytes:
    acl = merge_effective_acl(
        context.policy, context.domain.definitions, administrator=context.administrator
    )
    plan = compile_access_plan(
        acl,
        context.domain.definitions,
        graph=context.graph,
        actor_id=context.actor_id,
        groups=context.groups,
    )
    return encode_access_plan_snapshot(plan, context)


def _represented(fields: FieldSetSnapshot, domain: tuple[UUID, ...]) -> frozenset[UUID]:
    # This is only a test oracle using the existing field representation.
    return FieldAccessPlan(
        fields.representation, frozenset(domain), frozenset(fields.members)
    ).allowed_ids()


def test_applied_identity_revision_distinguishes_recreated_field_domain() -> None:
    definition = _definition()
    recreated = replace(
        definition,
        id=uuid4(),
        fields=tuple(replace(item, id=uuid4()) for item in definition.fields),
    )
    first, second = applied_domain((definition,)), applied_domain((recreated,))
    assert (
        first.source_revision == second.source_revision == source_digest((definition,))
    )
    assert first.identity_revision != second.identity_revision
    assert metadata_snapshot_key("applied", _stamp(first)) != metadata_snapshot_key(
        "applied", _stamp(second)
    )


def test_domain_ordering_is_not_an_identity_change() -> None:
    definition = _definition()
    other = parse_definition(
        {
            "formatVersion": 2,
            "key": "Other",
            "titleField": "name",
            "fields": {"name": {"type": "short_text", "required": True}},
        }
    )
    first = applied_domain((definition, other))
    second = applied_domain(
        (other, replace(definition, fields=tuple(reversed(definition.fields))))
    )
    assert (first.source_revision, first.identity_revision) == (
        second.source_revision,
        second.identity_revision,
    )


def test_ambiguous_applied_identity_is_rejected() -> None:
    definition = _definition()
    with pytest.raises(ValueError, match="unique"):
        applied_domain((definition, definition))
    repeated = replace(definition, fields=(*definition.fields, definition.fields[0]))
    with pytest.raises(ValueError, match="unique"):
        applied_domain((repeated,))


@pytest.mark.parametrize(
    ("count", "representation"),
    [(10, "FULL"), (9, "ALL_EXCEPT"), (2, "ONLY"), (0, "NONE")],
)
def test_existing_compact_plan_has_faithful_wire_sets(
    count: int, representation: str
) -> None:
    definition = _definition()
    context = _context(definition, count)
    snapshot = decode_access_plan_snapshot(_payload(context), context)
    assert isinstance(snapshot, AccessPlanWireSnapshot)
    fields = snapshot.objects[definition.key]
    assert fields.edit.representation == representation
    expected = frozenset(item.id for item in definition.fields[:count])
    write_domain = tuple(field.id for field in definition.fields)
    assert _represented(fields.read, fields.field_domain) == expected | {
        field.id for field in readable_fields(definition) if field.storage == "envelope"
    }
    assert _represented(fields.edit, write_domain) == expected
    assert (
        _represented(fields.initial_values, write_domain)
        == _represented(fields.inverse_edit, write_domain)
        == expected
    )
    assert not hasattr(snapshot, "allows")
    assert not hasattr(snapshot, "project_values")


@pytest.mark.parametrize(
    "change",
    [
        "actor",
        "revision",
        "rules",
        "groups",
        "administrator",
        "reference",
        "self_profile",
        "identity",
        "applicability",
        "graph",
    ],
)
def test_candidate_cannot_cross_authority_or_security_modes(change: str) -> None:
    definition = _definition()
    context = _context(definition)
    payload = _payload(context)
    if change == "actor":
        newer = replace(context, actor_id=uuid4())
    elif change == "revision":
        newer = replace(context, policy=replace(context.policy, revision=43))
    elif change == "rules":
        rule = Permission(definition.key, "read", "denied", "name")
        newer = replace(
            context,
            policy=replace(
                context.policy, permissions=(*context.policy.permissions, rule)
            ),
        )
    elif change == "groups":
        newer = replace(context, groups=(uuid4(),))
    elif change == "administrator":
        newer = replace(context, administrator=True)
    elif change == "reference":
        newer = replace(context, mode="reference", reference_object="User")
    elif change == "self_profile":
        newer = replace(context, mode="self_profile", reference_object="User")
    elif change == "identity":
        newer = replace(
            context,
            domain=applied_domain(
                (
                    replace(
                        definition,
                        fields=(
                            replace(definition.fields[0], id=uuid4()),
                            *definition.fields[1:],
                        ),
                    ),
                )
            ),
        )
    elif change == "applicability":
        hidden = replace(
            definition,
            fields=(
                replace(definition.fields[0], api_read=False),
                *definition.fields[1:],
            ),
        )
        newer = replace(context, domain=applied_domain((hidden,)))
    else:
        newer = replace(context, graph=RelationGraph((definition,)))
    assert access_plan_snapshot_key(newer) != access_plan_snapshot_key(context)
    assert decode_access_plan_snapshot(payload, newer) is None


def test_encoder_rejects_a_plan_from_another_actor() -> None:
    definition = _definition()
    context = _context(definition)
    plan = compile_access_plan(
        merge_effective_acl(context.policy, (definition,)),
        (definition,),
        actor_id=uuid4(),
    )
    with pytest.raises(ValueError, match="authoritative"):
        encode_access_plan_snapshot(plan, context)


@pytest.mark.parametrize("payload", [None, b"", b"not-json", b"[]", b"null", b"\xff"])
def test_malformed_plan_is_a_miss(payload: bytes | None) -> None:
    assert decode_access_plan_snapshot(payload, _context(_definition())) is None


@pytest.mark.parametrize(
    "change",
    [
        "version",
        "boolean-version",
        "float-version",
        "unknown-key",
        "foreign-field",
        "duplicate-field",
        "edit-above-read",
        "missing-action",
    ],
)
def test_invalid_plan_wire_structure_is_not_a_hit(change: str) -> None:
    definition = _definition()
    context = _context(definition, 9)
    payload = _payload(context)
    snapshot = AccessPlanWireSnapshot.model_validate_json(payload)
    version = f'"format_version":{snapshot.format_version}'.encode()
    if change == "version":
        payload = payload.replace(version, b'"format_version":9')
    elif change == "boolean-version":
        payload = payload.replace(version, b'"format_version":true')
    elif change == "float-version":
        payload = payload.replace(version, b'"format_version":2.0')
    elif change == "unknown-key":
        payload = b'{"unexpected":true,' + payload[1:]
    else:
        key = definition.key
        item = snapshot.objects[key]
        if change == "foreign-field":
            modified = item.model_copy(
                update={"read": item.read.model_copy(update={"members": (uuid4(),)})}
            )
        elif change == "duplicate-field":
            modified = item.model_copy(
                update={"field_domain": (*item.field_domain, item.field_domain[0])}
            )
        elif change == "edit-above-read":
            modified = item.model_copy(
                update={
                    "edit": item.edit.model_copy(
                        update={"representation": "FULL", "members": ()}
                    )
                }
            )
        else:
            modified = item.model_copy(
                update={
                    "scopes": {
                        action: scope
                        for action, scope in item.scopes.items()
                        if action != "read"
                    }
                }
            )
        payload = (
            snapshot.model_copy(update={"objects": {key: modified}})
            .model_dump_json()
            .encode()
        )
    assert decode_access_plan_snapshot(payload, context) is None


def test_own_and_group_row_targets_remain_identical_wire_references() -> None:
    user = parse_definition(
        {
            "formatVersion": 2,
            "key": "User",
            "titleField": "name",
            "fields": {"name": {"type": "short_text", "required": True}},
        }
    )
    group = parse_definition(
        {
            "formatVersion": 2,
            "key": "Group",
            "titleField": "name",
            "fields": {"name": {"type": "short_text", "required": True}},
        }
    )
    owner = parse_definition(
        {
            "formatVersion": 2,
            "key": "Owned",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "owner": {"type": "relation"},
                "group": {"type": "relation"},
            },
            "relations": {
                "owner": {
                    "kind": "many_to_one",
                    "sourceField": "owner",
                    "target": "User",
                },
                "group": {
                    "kind": "many_to_one",
                    "sourceField": "group",
                    "target": "Group",
                },
            },
            "access": {"ownerField": "owner", "groupField": "group"},
        }
    )
    definitions = (user, group, owner)
    rule = Permission(owner.key, "read", "group")
    context = AccessPlanCacheContext(
        uuid4(),
        crm_policy(42, (rule,), ((rule,),)),
        applied_domain(definitions),
        administrator=False,
        groups=(uuid4(),),
        graph=RelationGraph(definitions),
    )
    snapshot = decode_access_plan_snapshot(_payload(context), context)
    assert snapshot is not None
    alternatives = snapshot.objects[owner.key].row_visibility["read"].alternatives
    assert [item.target_ids for item in alternatives] == [
        (context.actor_id,),
        context.groups,
    ]
    assert context.graph is not None
    assert alternatives[0].relation_id == context.graph.endpoint(owner.key, "owner").id


def test_metadata_wire_binds_source_publication_and_applied_ids() -> None:
    definition = _definition()
    domain = applied_domain((definition,))
    stamp = _stamp(domain)
    payload = encode_metadata_snapshot("applied", stamp, domain)
    snapshot = decode_metadata_snapshot(payload, "applied", stamp)
    assert isinstance(snapshot, AppliedDomain)
    assert snapshot.definitions[0].snapshot == definition.snapshot
    assert snapshot.definitions[0].id == definition.id
    assert {(item.key, item.id) for item in snapshot.definitions[0].fields} == {
        (item.key, item.id) for item in definition.fields
    }
    assert decode_metadata_snapshot(payload, "other", stamp) is None
    assert decode_metadata_snapshot(payload, "applied", _stamp(domain, 2)) is None
    assert (
        decode_metadata_snapshot(
            payload,
            "applied",
            _stamp(applied_domain((replace(definition, id=uuid4()),))),
        )
        is None
    )
    changed = parse_definition(
        {
            "formatVersion": 2,
            "key": "CacheExample",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "added": {"type": "short_text"},
            },
        }
    )
    assert (
        decode_metadata_snapshot(payload, "applied", _stamp(applied_domain((changed,))))
        is None
    )


@pytest.mark.parametrize(
    "change",
    [
        "version",
        "boolean-version",
        "float-version",
        "malformed-source",
        "changed-source",
        "changed-object-id",
        "changed-field-id",
        "duplicated-object",
        "unknown-key",
    ],
)
def test_corrupt_metadata_wire_is_a_miss(change: str) -> None:
    domain = applied_domain((_definition(),))
    stamp = _stamp(domain)
    payload = encode_metadata_snapshot("applied", stamp, domain)
    wire = MetadataWireSnapshot.model_validate_json(payload)
    version_field = f'"format_version":{wire.format_version}'.encode()
    if change == "version":
        payload = payload.replace(version_field, b'"format_version":999', 1)
    elif change == "boolean-version":
        payload = payload.replace(version_field, b'"format_version":true', 1)
    elif change == "float-version":
        invalid_version = f'"format_version":{wire.format_version}.0'.encode()
        payload = payload.replace(version_field, invalid_version, 1)
    elif change == "unknown-key":
        payload = b'{"unexpected":true,' + payload[1:]
    else:
        item = wire.objects[0]
        if change == "malformed-source":
            item = item.model_copy(update={"snapshot": "not-json"})
        elif change == "changed-source":
            item = item.model_copy(
                update={"snapshot": item.snapshot.replace('"physical"', '"virtual"')}
            )
        elif change == "changed-object-id":
            item = item.model_copy(update={"id": uuid4()})
        elif change == "changed-field-id":
            item = item.model_copy(
                update={
                    "fields": (
                        item.fields[0].model_copy(update={"id": uuid4()}),
                        *item.fields[1:],
                    )
                }
            )
        values = (item, item) if change == "duplicated-object" else (item,)
        payload = wire.model_copy(update={"objects": values}).model_dump_json().encode()
    assert decode_metadata_snapshot(payload, "applied", stamp) is None
