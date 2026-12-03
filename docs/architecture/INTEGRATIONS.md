# Integrations

External clients use [integration identities](IDENTITY.md) and API credentials managed by the [integration routes](../../app/server/src/mp_crm/api/integration_routes.py). The actor's grants constrain every API request. Authored workflow actions can expose an API entry when their placement and access policy allow it.

[Event subscriptions](../../app/server/src/mp_crm/core/integrations/subscriptions.py) associate authorized external consumers with application events. Event projection and delivery are separate steps. The durable worker applies outbound transport policy and delivery tracking. Integrators should allow retries and correlate deliveries by identity.

An incoming workflow webhook starts a run under the configured workflow authority. That entry contract is separate from outbound event subscription. See [workflow definitions](WORKFLOWS.md) and [execution](WORKFLOW_EXECUTION.md).
