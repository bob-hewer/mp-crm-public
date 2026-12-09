# Authentication

The [login service](../../app/server/src/mp_crm/core/auth/login_service.py) uses account and address throttling and delegates verification to the configured password hasher. The bundled adapter uses Argon2. Successful browser login issues an opaque session secret in an HTTP-only cookie and a CSRF token. Persistence uses token digests. Session description, rotation and logout are explicit endpoints.

The [HTTP session boundary](../../app/server/src/mp_crm/api/session_boundary.py) applies browser origin checks and requires a valid CSRF token for session-authenticated mutations. Cookie settings and the trusted web origin are deployment inputs. Session state, account block status, expiry and credential refresh are application checks inside the operation boundary.

First administrator setup, invitation and password reset show a requirements checklist next to the new password. The checklist and client validation count Unicode code points and detect unpaired surrogates, following account-service validation. The help reports compliance with length and encoding requirements. The account service remains authoritative for password acceptance. Draft passwords stay in the form until the credential submission.

API credentials authenticate integration identities through a scoped bearer path where the route permits it. [API access](../../app/server/src/mp_crm/core/auth/api_access.py) resolves the effective principal. Domain authorization then determines which data and operations that principal can access.
