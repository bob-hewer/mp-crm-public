"""Post-commit observation port; observers never participate in the transaction."""

from typing import Protocol

from mp_crm.core.execution.changes import Change


class ICommitObserver(Protocol):
    def after_commit(self, changes: tuple[Change, ...]) -> None:
        """Observe a successfully committed application change-set."""
        ...
