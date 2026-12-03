"""Opt-in request measurements; section timings are inclusive and never additive.

The existing request correlation identifies a transient summary, not persisted
execution state. SQL parameters/text and unresolved URL paths are never emitted.
"""

import gc
import hashlib
import re
from collections.abc import Awaitable, Callable, Generator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import wraps
from time import perf_counter, thread_time
from types import CoroutineType


@dataclass(slots=True)
class SqlMeasurement:
    count: int = 0
    total_ms: float = 0
    max_ms: float = 0


@dataclass(slots=True)
class RequestProfile:
    started: float = field(default_factory=perf_counter)
    sql: dict[str, SqlMeasurement] = field(default_factory=dict[str, SqlMeasurement])
    pending_sql: dict[int, tuple[str, float]] = field(
        default_factory=dict[int, tuple[str, float]]
    )
    sections: dict[str, float] = field(default_factory=dict[str, float])
    sync_cpu: dict[str, float] = field(default_factory=dict[str, float])
    sync_counts: dict[str, int] = field(default_factory=dict[str, int])
    preheaders_ms: float | None = None
    gc_overlap_count: int = 0
    gc_overlap_ms: float = 0
    gc_started: float | None = None

    def response_started(self) -> None:
        if self.preheaders_ms is None:
            self.preheaders_ms = (perf_counter() - self.started) * 1000

    def gc_event(self, phase: str, _info: dict[str, int]) -> None:
        # GC blocks the process, potentially overlapping several requests. A
        # callback per active profile measures overlap, not its causal allocator.
        if phase == "start":
            self.gc_started = perf_counter()
        elif phase == "stop" and self.gc_started is not None:
            self.gc_overlap_count += 1
            self.gc_overlap_ms += (perf_counter() - self.gc_started) * 1000
            self.gc_started = None

    def sql_started(self, context: object, statement: str) -> None:
        # Literals are removed even for handwritten text() statements. Only the
        # structural digest survives; no parameters or SQL text reach logging.
        structural = re.sub(r"'(?:''|[^'])*'", "?", statement)
        structural = re.sub(r"\b[0-9]+(?:\.[0-9]+)?\b", "?", structural)
        signature = hashlib.sha256(" ".join(structural.split()).encode()).hexdigest()
        self.sql.setdefault(signature, SqlMeasurement()).count += 1
        self.pending_sql[id(context)] = (signature, perf_counter())

    def sql_finished(self, context: object) -> None:
        pending = self.pending_sql.pop(id(context), None)
        if pending is None:
            return
        signature, started = pending
        elapsed = (perf_counter() - started) * 1000
        sample = self.sql[signature]
        sample.total_ms += elapsed
        sample.max_ms = max(sample.max_ms, elapsed)

    def summary(self) -> dict[str, object]:
        return {
            "wallMs": round((perf_counter() - self.started) * 1000, 3),
            "preheadersMs": self.preheaders_ms,
            "sqlCount": sum(sample.count for sample in self.sql.values()),
            "sqlMs": round(sum(sample.total_ms for sample in self.sql.values()), 3),
            "sqlIncomplete": len(self.pending_sql),
            "sqlSignatures": [
                {
                    "signature": signature,
                    "count": sample.count,
                    "totalMs": round(sample.total_ms, 3),
                    "maxMs": round(sample.max_ms, 3),
                }
                for signature, sample in sorted(
                    self.sql.items(), key=lambda row: row[1].total_ms, reverse=True
                )
            ],
            "acquireMs": self.sections.get("acquire"),
            "aclMs": self.sections.get("acl"),
            "metadataMs": self.sections.get("metadata"),
            "calculationMs": self.sections.get("calculation"),
            "translationsMs": self.sections.get("translations"),
            "catalogueMs": self.sections.get("catalogue"),
            "metadataProjectionMs": self.sections.get("metadataProjection"),
            "metadataProjectionThreadCpuMs": self.sync_cpu.get("metadataProjection"),
            "metadataProjectionCount": self.sync_counts.get("metadataProjection"),
            "gcOverlapCount": self.gc_overlap_count,
            "gcOverlapMs": self.gc_overlap_ms,
            "gcTimings": "process overlap; not attributed request cause",
            "sectionTimings": "inclusive",
            "lockWaitMs": None,
            "poolWaitMs": None,
            "workflowMs": None,
        }


_PROFILE: ContextVar[RequestProfile | None] = ContextVar(
    "mp_crm_request_profile", default=None
)


def current_profile() -> RequestProfile | None:
    return _PROFILE.get()


@contextmanager
def request_profile() -> Generator[RequestProfile]:
    profile = RequestProfile()
    token = _PROFILE.set(profile)
    gc.callbacks.append(profile.gc_event)
    try:
        yield profile
    finally:
        gc.callbacks.remove(profile.gc_event)
        _PROFILE.reset(token)


@contextmanager
def profile_section(name: str) -> Generator[None]:
    profile = current_profile()
    if profile is None:
        yield
        return
    started = perf_counter()
    try:
        yield
    finally:
        profile.sections[name] = (
            profile.sections.get(name, 0) + (perf_counter() - started) * 1000
        )


def measured[**P, R](
    name: str,
) -> Callable[
    [Callable[P, Awaitable[R]]], Callable[P, CoroutineType[object, object, R]]
]:
    def decorate(
        operation: Callable[P, Awaitable[R]],
    ) -> Callable[P, CoroutineType[object, object, R]]:
        @wraps(operation)
        async def wrapped(*args: P.args, **kwargs: P.kwargs) -> R:
            with profile_section(name):
                return await operation(*args, **kwargs)

        return wrapped

    return decorate


def measured_sync[**P, R](
    name: str,
) -> Callable[[Callable[P, R]], Callable[P, R]]:
    """Thread CPU is meaningful here because the operation cannot await/yield."""

    def decorate(operation: Callable[P, R]) -> Callable[P, R]:
        @wraps(operation)
        def wrapped(*args: P.args, **kwargs: P.kwargs) -> R:
            profile = current_profile()
            if profile is None:
                return operation(*args, **kwargs)
            cpu_started = thread_time()
            try:
                with profile_section(name):
                    return operation(*args, **kwargs)
            finally:
                profile.sync_cpu[name] = (
                    profile.sync_cpu.get(name, 0) + (thread_time() - cpu_started) * 1000
                )
                profile.sync_counts[name] = profile.sync_counts.get(name, 0) + 1

        return wrapped

    return decorate
