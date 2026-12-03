from dataclasses import dataclass

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.integrations.subscriptions import EventSubscriptions


@dataclass(frozen=True)
class IntegrationEventHttpServices:
    boundary: SessionHttpBoundary
    subscriptions: EventSubscriptions
