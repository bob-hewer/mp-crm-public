"""Terminal and pipe input for the trusted account CLI, without secret echo."""

import getpass
import sys
import warnings

from mp_crm.core.identity.errors import IdentityValidationError
from mp_crm.core.identity.validation import MAX_PASSWORD_LENGTH, validate_password


def read_password(*, from_stdin: bool) -> str:
    """Read one password without argv/environment storage or implicit echo."""
    if from_stdin:
        password = sys.stdin.read(MAX_PASSWORD_LENGTH + 3)
        if password.endswith("\r\n"):
            password = password[:-2]
        elif password.endswith("\n"):
            password = password[:-1]
        if "\n" in password or "\r" in password:
            message = "stdin must contain exactly one password line"
            raise IdentityValidationError(message)
    else:
        if not sys.stdin.isatty():
            message = "A terminal or explicit --password-stdin is required"
            raise IdentityValidationError(message)
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                password = getpass.getpass("Password: ")
                confirmation = getpass.getpass("Confirm password: ")
        except (getpass.GetPassWarning, EOFError):
            message = "Secure terminal password input is unavailable"
            raise IdentityValidationError(message) from None
        if password != confirmation:
            message = "Passwords do not match"
            raise IdentityValidationError(message)
    validate_password(password)
    return password
