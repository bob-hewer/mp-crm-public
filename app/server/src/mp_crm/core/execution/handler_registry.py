"""Version-exact trusted handler lookup; never import a path from persisted input."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.i_job_handler import IJobFailureRecovery

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Mapping, Sequence

    from mp_crm.core.execution.i_job_handler import IJobHandler
    from mp_crm.core.execution.models import HandlerKey, JobRecord, JobRequest


type JobCancellation = Callable[[JobRecord, int], Awaitable[JobRecord]]


class HandlerRegistry:
    def __init__(
        self,
        handlers: Sequence[IJobHandler] = (),
        *,
        external: Sequence[HandlerKey] = (),
        cancellations: Mapping[HandlerKey, JobCancellation] | None = None,
    ) -> None:
        self._handlers: dict[HandlerKey, IJobHandler] = {}
        for handler in handlers:
            handler.key.validate()
            if handler.key in self._handlers:
                raise ExecutionValidationError
            self._handlers[handler.key] = handler
        self._external = tuple(external)
        if len(set(external)) != len(external) or set(external) & self._handlers.keys():
            raise ExecutionValidationError
        for key in external:
            key.validate()
        self._cancellations = dict(cancellations or {})
        if self._cancellations.keys() - set(self.supported_keys()):
            raise ExecutionValidationError

    def keys(self) -> tuple[HandlerKey, ...]:
        return tuple(sorted(self._handlers))

    def supported_keys(self) -> tuple[HandlerKey, ...]:
        """Installed signatures include independent delivery lanes, never get()."""
        return tuple(sorted((*self._handlers, *self._external)))

    def get(self, key: HandlerKey) -> IJobHandler:
        handler = self._handlers.get(key)
        if handler is None:
            raise ExecutionValidationError
        return handler

    def recover_failure(self, job: JobRecord, code: str) -> JobRequest | None:
        handler = self._handlers.get(job.handler)
        return (
            handler.recover_failure(job, code)
            if isinstance(handler, IJobFailureRecovery)
            else None
        )

    async def cancel(self, job: JobRecord, expected_version: int) -> JobRecord | None:
        """An installed owner may finalize its state in the caller's transaction."""
        cancel = self._cancellations.get(job.handler)
        return None if cancel is None else await cancel(job, expected_version)
