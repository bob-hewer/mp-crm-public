"""Encrypted recoverable secrets with an atomically published private local key."""

import os
from contextlib import suppress
from pathlib import Path
from tempfile import NamedTemporaryFile

from cryptography.fernet import Fernet


class SecretCipher:
    def __init__(self, key_path: Path) -> None:
        key_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if not key_path.exists():
            with NamedTemporaryFile(dir=key_path.parent, delete=False) as temporary:
                path = Path(temporary.name)
                temporary.write(Fernet.generate_key())
                temporary.flush()
                os.fsync(temporary.fileno())
            try:
                with suppress(FileExistsError):
                    os.link(path, key_path)
            finally:
                path.unlink()
        self._fernet = Fernet(key_path.read_bytes())

    def seal(self, token: str) -> bytes:
        return self._fernet.encrypt(token.encode("ascii"))

    def open(self, ciphertext: bytes) -> str:
        return self._fernet.decrypt(ciphertext).decode("ascii")
