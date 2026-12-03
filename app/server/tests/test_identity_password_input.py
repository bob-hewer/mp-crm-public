"Password input tests do not require a database, CLI container or subprocess."

import getpass
import io
import sys
import warnings

import pytest

from mp_crm.bootstrap.identity_password_input import read_password
from mp_crm.core.identity.errors import IdentityValidationError


class TerminalInput(io.StringIO):
    def isatty(self) -> bool:
        return True


@pytest.mark.parametrize("ending", ["", "\n", "\r\n"])
def test_password_pipe_keeps_significant_spaces(
    monkeypatch: pytest.MonkeyPatch, ending: str
) -> None:
    value = "  significant password spaces  "
    monkeypatch.setattr(sys, "stdin", io.StringIO(value + ending))
    assert read_password(from_stdin=True) == value


@pytest.mark.parametrize("value", ["", "short", "x" * 1025, "x" * 14 + "\n\n"])
def test_password_pipe_rejects_invalid_input(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setattr(sys, "stdin", io.StringIO(value))
    with pytest.raises(IdentityValidationError):
        read_password(from_stdin=True)


def test_password_does_not_implicitly_read_a_pipe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(sys, "stdin", io.StringIO("correct horse battery staple"))
    with pytest.raises(IdentityValidationError):
        read_password(from_stdin=False)


def test_password_terminal_requires_confirmation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(sys, "stdin", TerminalInput())
    responses = iter(["correct horse battery staple", "another lengthy password"])

    def prompt(_: str) -> str:
        return next(responses)

    monkeypatch.setattr(getpass, "getpass", prompt)
    with pytest.raises(IdentityValidationError, match="Passwords do not match"):
        read_password(from_stdin=False)


def test_password_terminal_refuses_echo_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(sys, "stdin", TerminalInput())

    def unsafe_prompt(_: str) -> str:
        warnings.warn("echo unavailable", getpass.GetPassWarning, stacklevel=2)
        return "must not be accepted"

    monkeypatch.setattr(getpass, "getpass", unsafe_prompt)
    with pytest.raises(IdentityValidationError, match="Secure terminal"):
        read_password(from_stdin=False)
