"""Identity results wrap generic records; they never define a second User schema."""

from dataclasses import dataclass, field

from mp_crm.records.models import RecordResult


@dataclass(frozen=True, slots=True)
class AccountCredentials:
    """Private authentication input; not a public entity or generic record field."""

    user: RecordResult
    password_hash: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class BootstrapResult:
    """A bootstrap result contains the ordinary metadata-driven record envelope."""

    user: RecordResult
    created: bool
