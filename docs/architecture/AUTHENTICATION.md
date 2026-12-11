# Authentication

The [login service](../../app/server/src/mp_crm/core/auth/login_service.py) uses account and address throttling and delegates verification to the configured password hasher. The bundled adapter uses Argon2. Successful browser login issues an opaque session secret in an HTTP-only cookie and a CSRF token. Persistence uses token digests. Session description, rotation and logout are explicit endpoints.

The [HTTP session boundary](../../app/server/src/mp_crm/api/session_boundary.py) applies browser origin checks and requires a valid CSRF token for session-authenticated mutations. Cookie settings and the trusted web origin are deployment inputs. Session state, account block status, expiry and credential refresh are application checks inside the operation boundary.

First administrator setup, invitation and password reset show a requirements checklist next to the new password. The checklist and client validation count Unicode code points and detect unpaired surrogates, following account-service validation. The help reports compliance with length and encoding requirements. The account service remains authoritative for password acceptance. Draft passwords stay in the form until the credential submission.

API credentials authenticate integration identities through a scoped bearer path where the route permits it. [API access](../../app/server/src/mp_crm/core/auth/api_access.py) resolves the effective principal. Domain authorization then determines which data and operations that principal can access.

## Password sign-in limits in Go

The browser password endpoint counts consecutive failed credential checks independently for each normalized login across addresses and for each client IP across logins. Unknown logins follow the same rules. A credential submission with an invalid login name still counts against its IP. Requests rejected before credential verification, including attempts during a ban, do not advance a counter or extend a deadline. An existing session and an integration key remain usable.

| Optional setting | Consecutive failures by default | Effect of reaching the threshold |
| --- | ---: | --- |
| `LOGIN_ACCOUNT_ATTEMPTS` | 10 | Block this login for 10 minutes from the last failure. The next series starts after the cooldown. |
| `LOGIN_IP_INITIAL_ATTEMPTS` | 100 | Block this IP for one hour from the last failure. |
| `LOGIN_IP_AFTER_HOUR_ATTEMPTS` | 5 | Once the hourly ban has expired, block this IP for 24 hours on reaching this threshold. |
| `LOGIN_IP_AFTER_DAY_ATTEMPTS` | 5 | Once the daily ban has expired, block this IP until a manual reset. |

Each threshold accepts a positive integer up to 2147483647. Omit any of the four to keep its default. The durations are fixed. Restart the server to apply changed thresholds. Existing bans keep their deadlines. The new thresholds apply at the next failed credential check.

There is no observation window. A successful credential check clears the current series for its login and IP. An IP that has already served a ban stays at its current escalation stage. PostgreSQL retains the counters and stages across restarts. An unfinished series, including one for an unknown login, can therefore occupy a row indefinitely. Account keys are stored as digests. The [store](../../mp-backend/internal/postgres/login_guard.go) serializes each credential check with competing changes for that IP and login. A busy check can be retried without advancing a counter. A restriction returns HTTP 429 with `too_many_login_attempts` and does not identify which counter triggered it. Backend unavailability and exhausted server capacity can return 503.

A signed-in human administrator can clear one address with `POST /api/web/admin/iam/login-ip/reset`, a trusted origin, the session CSRF header and JSON such as `{"ip":"192.0.2.1"}`. Success returns 204, including when there was nothing to clear. A local operator can run `mpcrm iam unblock-ip 192.0.2.1` through the private control socket even when browser sign-in is blocked. Both paths clear the IP series, active ban and escalation stage. Future attempts start at the initial threshold. The reset leaves account cooldowns untouched. PostgreSQL records the prior state and the resetting administrator, or a local operator marker, when an address had state. The public API exposes no reset operation.

### Client address behind a proxy

By default the native daemon uses its TCP peer for login limits. Configure `HTTP_TRUSTED_PROXY` with the IP or hostname of the immediate reverse proxy only if it replaces incoming forwarding headers with a single verified client IP in `X-Forwarded-For`. Headers from any other peer are ignored. If the trusted proxy supplies an ambiguous or missing address, or its configured name cannot be resolved, password sign-in returns 503. Forwarded addresses never authorize a request.

The bundled Compose server trusts the Caddy service named `proxy`. Its development Caddyfile discards any incoming `X-Forwarded-For` and forwards its TCP peer. If another proxy or NAT sits in front of Caddy, multiple clients may therefore share one counter. Configure a verified forwarding chain at the edge before relying on per-client limits in that deployment.
