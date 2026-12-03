"""Applied UI resources and a source pointer, not a second editable entity schema."""

from sqlalchemy import CheckConstraint, Column, Integer, MetaData, String, Table, Text

METADATA = MetaData()
REVISION = 2
LOCK = 71092026091596
marker = Table(
    "mp_configuration_schema",
    METADATA,
    Column("singleton", Integer, primary_key=True),
    Column("revision", Integer, nullable=False),
    CheckConstraint("singleton = 1", name="ck_mp_config_schema_singleton"),
)
resources = Table(
    "mp_configuration_resource",
    METADATA,
    Column("singleton", Integer, primary_key=True),
    Column("navigation_json", Text, nullable=False),
    Column("translations_json", Text, nullable=False),
    Column("catalogs_json", Text, nullable=False, server_default="[]"),
    Column("source_digest", String(64)),
    CheckConstraint("singleton = 1", name="ck_mp_config_resource_singleton"),
)
