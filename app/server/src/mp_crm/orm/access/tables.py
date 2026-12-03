"""Private security bindings refer to metadata-generated User/Group/Role tables."""

from dataclasses import dataclass

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    ForeignKey,
    Index,
    Integer,
    MetaData,
    String,
    Table,
    Uuid,
)

from mp_crm.core.access.models import BindingKind

ACCESS_SCHEMA_REVISION = 9


@dataclass(frozen=True, slots=True)
class AccessTables:
    marker: Table
    group_members: Table
    user_roles: Table
    group_roles: Table
    permissions: Table

    def binding(self, kind: BindingKind) -> Table:
        return {
            "group_member": self.group_members,
            "user_role": self.user_roles,
            "group_role": self.group_roles,
        }[kind]

    def owned(self) -> tuple[Table, ...]:
        return (
            self.marker,
            self.group_members,
            self.user_roles,
            self.group_roles,
            self.permissions,
        )


def _binding(metadata: MetaData, name: str, source: Table, target: Table) -> Table:
    table = Table(
        name,
        metadata,
        Column(
            "source_id",
            Uuid(as_uuid=True),
            ForeignKey(source.c.record_id, ondelete="RESTRICT"),
            primary_key=True,
        ),
        Column(
            "target_id",
            Uuid(as_uuid=True),
            ForeignKey(target.c.record_id, ondelete="RESTRICT"),
            primary_key=True,
        ),
    )
    Index(f"ix_{name}_target", table.c.target_id)
    return table


def access_tables(
    user: Table, group: Table, role: Table, _objects: Table
) -> AccessTables:
    metadata = MetaData()
    marker = Table(
        "mp_access_schema",
        metadata,
        Column("singleton", Boolean, primary_key=True),
        Column("schema_revision", Integer, nullable=False),
        Column("policy_revision", BigInteger, nullable=False),
        CheckConstraint("singleton = true", name="ck_access_singleton"),
        CheckConstraint("policy_revision > 0", name="ck_access_policy_revision"),
    )
    members = _binding(metadata, "access_group_member", group, user)
    user_roles = _binding(metadata, "access_user_role", user, role)
    group_roles = _binding(metadata, "access_group_role", group, role)
    permissions = Table(
        "access_role_permission",
        metadata,
        Column(
            "role_id",
            Uuid(as_uuid=True),
            ForeignKey(role.c.record_id, ondelete="RESTRICT"),
            primary_key=True,
        ),
        Column(
            "object_key",
            String(63),
            primary_key=True,
        ),
        Column("field_key", String(63), primary_key=True),
        Column("action", String(16), primary_key=True),
        Column("scope", String(16), nullable=False),
        CheckConstraint(
            "scope IN ('all', 'denied', 'own', 'group')", name="ck_access_scope"
        ),
        CheckConstraint(
            ("(field_key = '' AND action <> 'assign') OR scope IN ('all','denied')"),
            name="ck_access_row_scope",
        ),
        CheckConstraint(
            (
                "(field_key = '' AND action IN ('read','create','update"
                "','archive','restore','delete','relate','assign'"
                ",'read_feed','comment','attach','*')) OR (field_ke"
                "y <> '' AND action IN ('read','update'))"
            ),
            name="ck_access_rule_action",
        ),
    )
    return AccessTables(marker, members, user_roles, group_roles, permissions)
