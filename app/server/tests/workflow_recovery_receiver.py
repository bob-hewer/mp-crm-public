"""Real local HTTP receiver with an independent durable idempotency ledger."""

from __future__ import annotations

import json
import socket
import sqlite3
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Generator
    from pathlib import Path


class Receiver:
    def __init__(self, ledger: Path, *, drop: bool = False) -> None:
        self.ledger = ledger
        self.drop = drop
        with closing(sqlite3.connect(ledger)) as connection, connection:
            connection.execute(
                "CREATE TABLE effects (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL)"
            )

    def accept(self, key: str) -> None:
        with closing(sqlite3.connect(self.ledger)) as connection, connection:
            connection.execute(
                "INSERT INTO effects VALUES (?, 1) ON CONFLICT(key) "
                "DO UPDATE SET attempts = attempts + 1",
                (key,),
            )

    def counts(self) -> tuple[int, int]:
        with closing(sqlite3.connect(self.ledger)) as connection:
            row = connection.execute(
                "SELECT count(*), coalesce(sum(attempts), 0) FROM effects"
            ).fetchone()
        return int(row[0]), int(row[1])

    @contextmanager
    def serve(self) -> Generator[str]:
        receiver = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                receiver.accept(self.headers["Idempotency-Key"])
                if receiver.drop:
                    self.connection.shutdown(socket.SHUT_RDWR)
                    self.connection.close()
                    return
                body = json.dumps({"accepted": True}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - stdlib override.
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
            if thread.is_alive():
                message = "Synthetic recovery receiver did not stop"
                raise RuntimeError(message)
