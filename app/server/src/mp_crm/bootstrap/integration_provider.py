"""Integration subscriptions extend the existing journal and external worker loop."""

from dishka import Provider, Scope

from mp_crm.api.integration_event_services import IntegrationEventHttpServices
from mp_crm.bootstrap.workflow_provider import (
    EventConditionResources,
    event_record_access,
)
from mp_crm.core.integrations.event_deliveries import IntegrationEventDeliveries
from mp_crm.core.integrations.event_projection import IntegrationEventProjection
from mp_crm.core.integrations.i_subscription_repository import ISubscriptionRepository
from mp_crm.core.integrations.subscriptions import EventSubscriptions
from mp_crm.core.integrations.webhooks import (
    IIntegrationSecretCipher,
    IIntegrationWebhookTransport,
)
from mp_crm.orm.integrations.repository import SubscriptionRepository
from mp_crm.security.integration_cipher import IntegrationSecretCipher
from mp_crm.workers.integration_transport import IntegrationWebhookTransport
from mp_crm.workers.integration_webhook import IntegrationWebhookWorker


def integration_projection(
    resources: EventConditionResources,
) -> IntegrationEventProjection:
    return IntegrationEventProjection(*event_record_access(resources))


def create_integration_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(IntegrationSecretCipher, provides=IIntegrationSecretCipher)
    provider.provide(SubscriptionRepository, provides=ISubscriptionRepository)
    provider.provide(integration_projection, provides=IntegrationEventProjection)
    provider.provide(IntegrationEventDeliveries)
    provider.provide(EventSubscriptions)
    provider.provide(IntegrationEventHttpServices)
    provider.provide(IntegrationWebhookTransport, provides=IIntegrationWebhookTransport)
    provider.provide(IntegrationWebhookWorker)
    return provider
