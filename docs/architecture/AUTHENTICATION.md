# Authentication

The [login service](../../app/server/src/mp_crm/core/auth/login_service.py) uses account and address throttling and delegates verification to the configured password hasher. The bundled adapter uses Argon2. Successful browser login issues an opaque session secret in an HTTP-only cookie and a CSRF token. Persistence uses token digests. Session description, rotation and logout are explicit endpoints.

The [HTTP session boundary](../../app/server/src/mp_crm/api/session_boundary.py) applies browser origin checks and requires a valid CSRF token for session-authenticated mutations. Cookie settings and the trusted web origin are deployment inputs. Session state, account block status, expiry and credential refresh are application checks inside the operation boundary.

API credentials authenticate integration identities through a scoped bearer path where the route permits it. [API access](../../app/server/src/mp_crm/core/auth/api_access.py) resolves the effective principal. Domain authorization then determines which data and operations that principal can access.
