"""Deterministic F7 fixture, seeded through real PG constraints with bounded input.

Metadata publication belongs to the installed publisher HTTP API. Native inserts
below prepare synthetic data only and must never be included as CRM mutation
throughput. No production Python code is imported from the editable checkout.
"""

from __future__ import annotations

import hashlib
import json
import time
import tracemalloc
from typing import TYPE_CHECKING
from uuid import UUID

import psycopg
from psycopg import sql

from tests.automation_f7_runtime import require

if TYPE_CHECKING:
    from collections.abc import Callable

    import httpx

ROWS_PER_OBJECT = 50_000
LINKS_PER_PARENT = 20
RECORD_BATCH = 5_000
EDGE_BATCH = 5_000
PARENT_PREFIX = "f7000000-0000-0000-0000-"
CHILD_PREFIX = "f7000001-0000-0000-0000-"
QUANTITY_BUCKETS = 1_000
CONFIGURATION = "/api/admin/configuration"


def publish_documents(client: httpx.Client) -> dict[str, object]:
    """Use a real logged-in API client; no in-process publisher/container calls."""
    exported = client.get(CONFIGURATION + "/export")
    exported.raise_for_status()
    bundle = exported.json()["bundle"]
    require(isinstance(bundle, dict), "Configuration export must be an object")
    entities = bundle.get("entities")
    require(isinstance(entities, list), "Configuration entities must be a list")
    entities.extend(documents())
    planned = client.post(CONFIGURATION + "/plan", json={"bundle": bundle})
    planned.raise_for_status()
    plan = planned.json()
    published = client.post(
        CONFIGURATION + "/publish",
        json={
            "bundle": bundle,
            "expectedRevision": plan["baseRevision"],
            "expectedSourceDigest": plan["sourceDigest"],
        },
    )
    published.raise_for_status()
    return {"source_digest": plan["sourceDigest"], "publication": published.json()}


def fixture_id(kind: str, index: int) -> UUID:
    require(kind in {"parent", "child"}, "Unknown fixture object")
    require(0 <= index < ROWS_PER_OBJECT, "Fixture index out of range")
    prefix = PARENT_PREFIX if kind == "parent" else CHILD_PREFIX
    return UUID(prefix + f"{index:012x}")


def documents() -> list[dict[str, object]]:
    return [
        {
            "formatVersion": 2,
            "key": "F7Parent",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "children": {"type": "relation_many"},
                "total": {
                    "type": "rollup",
                    "storage": "column",
                    "config": {
                        "calculation": {"path": "children.quantity", "aggregate": "sum"}
                    },
                },
            },
            "relations": {
                "children": {
                    "kind": "many_to_many",
                    "sourceField": "children",
                    "target": "F7Child",
                    "targetField": "parents",
                }
            },
            "indexes": [{"key": "nameIndex", "fields": ["name"]}],
        },
        {
            "formatVersion": 2,
            "key": "F7Child",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "quantity": {"type": "integer", "defaultValue": 1},
                "parents": {"type": "relation_many"},
            },
            "indexes": [{"key": "quantityIndex", "fields": ["quantity"]}],
        },
    ]


def seed(
    raw_url: str, *, progress: Callable[[dict[str, object]], None]
) -> dict[str, object]:
    started = time.monotonic()
    tracemalloc.start()
    try:
        with psycopg.connect(raw_url, autocommit=True) as connection:
            objects = dict(
                connection.execute(
                    "SELECT key,id FROM mp_registry_object "
                    "WHERE key IN ('F7Parent','F7Child')"
                ).fetchall()
            )
            require(
                set(objects) == {"F7Parent", "F7Child"},
                "Publish fixture metadata first",
            )
            for key in objects:
                require(
                    connection.execute(
                        sql.SQL("SELECT count(*) FROM {}").format(
                            sql.Identifier("record_" + key)
                        )
                    ).fetchone()
                    == (0,),
                    "Fixture target must be empty",
                )
            edges = connection.execute(
                "SELECT tablename FROM pg_tables WHERE schemaname=current_schema() "
                "AND tablename LIKE 'rel_f7_parent_children_%'"
            ).fetchall()
            require(len(edges) == 1, "Expected the published relation storage owner")
            edge_table = str(edges[0][0])
            for key, prefix in (("F7Parent", PARENT_PREFIX), ("F7Child", CHILD_PREFIX)):
                for start in range(0, ROWS_PER_OBJECT, RECORD_BATCH):
                    stop = min(ROWS_PER_OBJECT, start + RECORD_BATCH)
                    connection.execute(
                        "INSERT INTO record_identity "
                        "(id,object_id,version,created_at,updated_at) "
                        "SELECT (%s||lpad(to_hex(i),12,'0'))::uuid,%s,1,"
                        "'2026-01-01'::timestamptz+i*interval '1 microsecond',"
                        "'2026-01-01'::timestamptz+i*interval '1 microsecond' "
                        "FROM generate_series(%s,%s-1) AS i",
                        (prefix, objects[key], start, stop),
                    )
                    if key == "F7Child":
                        statement = sql.SQL(
                            "INSERT INTO {} (record_id,name,quantity) "
                            "SELECT (%s||lpad(to_hex(i),12,'0'))::uuid,'Child '||i,"
                            "i %% %s FROM generate_series(%s,%s-1) AS i"
                        ).format(sql.Identifier("record_F7Child"))
                        parameters = (prefix, QUANTITY_BUCKETS, start, stop)
                    else:
                        statement = sql.SQL(
                            "INSERT INTO {} (record_id,name,total) "
                            "SELECT (%s||lpad(to_hex(i),12,'0'))::uuid,'Parent '||i,"
                            "(SELECT sum(((i+j) %% %s) %% %s) "
                            "FROM generate_series(0,%s-1) AS j) "
                            "FROM generate_series(%s,%s-1) AS i"
                        ).format(sql.Identifier("record_F7Parent"))
                        parameters = (
                            prefix,
                            ROWS_PER_OBJECT,
                            QUANTITY_BUCKETS,
                            LINKS_PER_PARENT,
                            start,
                            stop,
                        )
                    connection.execute(statement, parameters)
                    progress({"kind": "records", "object": key, "processed": stop})
            edge_count = ROWS_PER_OBJECT * LINKS_PER_PARENT
            for start in range(0, edge_count, EDGE_BATCH):
                stop = min(edge_count, start + EDGE_BATCH)
                connection.execute(
                    sql.SQL(
                        "INSERT INTO {} (source_id,target_id) "
                        "SELECT (%s||lpad(to_hex(k/%s),12,'0'))::uuid,"
                        "(%s||lpad(to_hex((k/%s+k %% %s) %% %s),12,'0'))::uuid "
                        "FROM generate_series(%s,%s-1) AS k"
                    ).format(sql.Identifier(edge_table)),
                    (
                        PARENT_PREFIX,
                        LINKS_PER_PARENT,
                        CHILD_PREFIX,
                        LINKS_PER_PARENT,
                        LINKS_PER_PARENT,
                        ROWS_PER_OBJECT,
                        start,
                        stop,
                    ),
                )
                progress({"kind": "edges", "processed": stop})
            for table in (
                "record_identity",
                "record_F7Parent",
                "record_F7Child",
                edge_table,
            ):
                connection.execute(sql.SQL("ANALYZE {}").format(sql.Identifier(table)))
            counts = {
                key: connection.execute(
                    sql.SQL("SELECT count(*) FROM {}").format(
                        sql.Identifier("record_" + key)
                    )
                ).fetchone()
                for key in objects
            }
            require(
                all(count == (ROWS_PER_OBJECT,) for count in counts.values()),
                "Seed row count mismatch",
            )
            require(
                connection.execute(
                    sql.SQL("SELECT count(*) FROM {}").format(
                        sql.Identifier(edge_table)
                    )
                ).fetchone()
                == (edge_count,),
                "Seed edge count mismatch",
            )
            inconsistent = connection.execute(
                sql.SQL(
                    "SELECT count(*) FROM (SELECT p.record_id FROM {} p JOIN {} e "
                    "ON e.source_id=p.record_id JOIN {} c ON c.record_id=e.target_id "
                    "GROUP BY p.record_id,p.total "
                    "HAVING p.total<>sum(c.quantity)) AS bad"
                ).format(
                    sql.Identifier("record_F7Parent"),
                    sql.Identifier(edge_table),
                    sql.Identifier("record_F7Child"),
                )
            ).fetchone()
            require(inconsistent == (0,), "Initial stored rollups must be correct")
        _, peak = tracemalloc.get_traced_memory()
        return {
            "business_records": ROWS_PER_OBJECT * 2,
            "edges": edge_count,
            "record_batch": RECORD_BATCH,
            "edge_batch": EDGE_BATCH,
            "python_traced_peak_bytes": peak,
            "seed_seconds": time.monotonic() - started,
            "deterministic_fixture_sha256": hashlib.sha256(
                f"parents={ROWS_PER_OBJECT};children={ROWS_PER_OBJECT};links={LINKS_PER_PARENT};ring=v1;quantity_mod={QUANTITY_BUCKETS}".encode()
            ).hexdigest(),
            "metadata_fixture_sha256": hashlib.sha256(
                json.dumps(documents(), sort_keys=True).encode()
            ).hexdigest(),
            "locality": (
                "Monotonic fixture UUIDs; each parent links to 20 adjacent child "
                "indexes in a ring. This is a declared locality case, "
                "not random graph evidence."
            ),
            "production_mutation_throughput_claimed": False,
        }
    finally:
        tracemalloc.stop()
