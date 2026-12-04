"""Private PostgreSQL databases for tests which need committed, multi-owner state."""

from __future__ import annotations

from contextlib import contextmanager
from typing import TYPE_CHECKING
from uuid import uuid4

import psycopg
from psycopg import sql
from sqlalchemy.engine import make_url

if TYPE_CHECKING:
    from collections.abc import Generator


@contextmanager
def owned_database(raw_url: str, *, template: str = "template0") -> Generator[str]:
    """Only drop the database created by this invocation, on the supplied test host."""
    url = make_url(raw_url)
    name = "mp_test_" + uuid4().hex
    owner_url = url.set(drivername="postgresql", database="postgres")
    with psycopg.connect(
        owner_url.render_as_string(hide_password=False), autocommit=True
    ) as connection:
        connection.execute(
            sql.SQL("CREATE DATABASE {} TEMPLATE {}").format(
                sql.Identifier(name), sql.Identifier(template)
            )
        )
        try:
            yield url.set(database=name).render_as_string(hide_password=False)
        finally:
            connection.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(name)))
