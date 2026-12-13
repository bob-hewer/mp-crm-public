# Authentication

The [login service](../../app/server/src/mp_crm/core/auth/login_service.py) uses account and address throttling and delegates verification to the configured password hasher. The bundled adapter uses Argon2. Successful browser login issues an opaque session secret in an HTTP-only cookie and a CSRF token. Persistence uses token digests. Session description, rotation and logout are explicit endpoints.

The [HTTP session boundary](../../app/server/src/mp_crm/api/session_boundary.py) applies browser origin checks and requires a valid CSRF token for session-authenticated mutations. Cookie settings and the trusted web origin are deployment inputs. Session state, account block status, expiry and credential refresh are application checks inside the operation boundary.

First administrator setup, invitation and password reset show a requirements checklist next to the new password. The checklist and client validation count Unicode code points and detect unpaired surrogates, following account-service validation. The help reports compliance with length and encoding requirements. The account service remains authoritative for password acceptance. Draft passwords stay in the form until the credential submission.

API credentials authenticate integration identities through a scoped bearer path where the route permits it. [API access](../../app/server/src/mp_crm/core/auth/api_access.py) resolves the effective principal. Domain authorization then determines which data and operations that principal can access.

## Browser profile and invitations in Go

The [profile adapter](../../mp-backend/internal/api/web/profile.go) operates on an active human browser session. Send the session cookie and, for mutations, the trusted Origin, `X-CSRF-Token` and JSON content type. These operations reject API keys and do not accept a target user, role selection, query parameters or an idempotency key. Responses are marked `no-store`.

| Browser operation | Input and result |
| --- | --- |
| `GET /api/web/profile` | Returns `subjectId`, normalized `login`, display `name` and current User record `version`. |
| `PUT /api/web/profile` | Send `{"name":"Dana Kim","version":4}`. Success returns the same projection with the accepted name and version. |
| `POST /api/web/admin/iam/invitations` | An administrator sends `{"login":"dana@example.com"}`. HTTP 201 returns `login`, UTC `expiresAt` and a confidential registration `url`. |

Only the display name is editable through this profile operation. The server trims surrounding whitespace and rejects control characters, empty names and names longer than 255 Unicode code points. A stale version returns HTTP 409 with `profile_conflict`. Refresh the profile before resubmitting. Membership changes can also advance the User version. Saving the current name at the correct version has no side effects. A real change updates the [User record](../../mp-backend/internal/postgres/profile.go), audit attributes, history and dependent calculations in the same transaction. Credentials and memberships remain untouched.

Invitation issuance checks the current administrator grant again inside the database transaction. The target follows the same login normalization as registration. An invalid login returns HTTP 400, an existing account returns HTTP 409 and a non-administrator receives HTTP 403. The browser operation uses a fixed lifetime of 24 hours. Neither lifetime nor privileges are selected by the request.

The response URL uses the configured browser origin and the form `/register#invitationKey=…`. Deliver it privately together with the normalized login. No email is sent. The URL is available only in the creation response. The database retains a digest and expiry. Send the fragment value as `invitationKey` in the [registration request](../ARCHITECTURE.md#browser-and-integration-api-contracts). Registration consumes a valid, unexpired key bound to the login in the transaction that creates the ordinary human account. Failed registration leaves it usable until expiry. The new user signs in separately. Expired invitations cannot be redeemed and are removed on later successful issuance.

## Password sign-in limits in Go

The browser password endpoint counts consecutive failed credential checks independently for each normalized login across addresses and for each client IP across logins. Unknown logins follow the same rules. A credential submission with an invalid login name still counts against its IP. Requests rejected before credential verification, including attempts during a ban, do not advance a counter or extend a deadline. An existing session and an integration key remain usable.

| Optional setting | Consecutive failures by default | Effect of reaching the threshold |
| --- | ---: | --- |
| `LOGIN_ACCOUNT_ATTEMPTS` | 10 | Block this login for 10 minutes from the last failure. The next series starts after the cooldown. |
| `LOGIN_IP_INITIAL_ATTEMPTS` | 100 | Block this IP for one hour from the last failure. |
| `LOGIN_IP_AFTER_HOUR_ATTEMPTS` | 5 | Once the hourly ban has expired, block this IP for 24 hours on reaching this threshold. |
| `LOGIN_IP_AFTER_DAY_ATTEMPTS` | 5 | Once the daily ban has expired, block this IP until a manual reset. |

Each threshold accepts a positive integer up to 2147483647. Omit any of the four to keep its default. The durations are fixed. Restart the server to apply changed thresholds. Existing bans keep their deadlines. The new thresholds apply at the next failed credential check.

There is no observation window. A successful credential check clears the current series for its login and IP. An IP that has already served a ban stays at its current escalation stage. PostgreSQL retains the counters and stages across restarts. An unfinished series, including one for an unknown login, can therefore occupy a row indefinitely. Account keys are stored as digests. The [store](../../mp-backend/internal/postgres/login_guard.go) serializes each credential check with competing changes for that IP and login. A busy check can be retried without advancing a counter. Backend unavailability and exhausted server capacity can return 503.

`POST /api/web/iam/login` returns HTTP 401 with `{"error":"unauthorized"}` for rejected credentials when no restriction takes effect. After a counted failure, the server takes the smallest number of remaining attempts across applicable limits. If that number is between 1 and 5 inclusive, the response includes it as an integer, for example `{"error":"unauthorized","remainingAttempts":5}`. The server omits the field above five and when the rejection did not count. The browser should use the latest response because another request can change the count.

Both `POST /api/web/iam/login` and `POST /api/web/iam/login/challenge` can return HTTP 429. The response never identifies the counter, client address, login or existence of an account. The same formats apply to unknown logins.

| HTTP 429 response body | Meaning |
| --- | --- |
| `{"error":"too_many_login_attempts","retryAfterSeconds":42}` | A temporary restriction is active. The server rounds the remaining duration up to a positive whole number of seconds and sends the same value in the `Retry-After` header. |
| `{"error":"too_many_login_attempts","requiresManualReset":true}` | There is no automatic expiry. An administrator or local operator must reset the restriction. |
| `{"error":"too_many_login_attempts"}` | A concurrent check or busy challenge prevented this attempt. There is no countdown. |

Only the temporary response includes `Retry-After`. The two optional fields never appear together. The [browser contract](../../mp-backend/tools/webopenapi/account_credentials.go) defines the response schemas.

A signed-in human administrator can clear one address with `POST /api/web/admin/iam/login-ip/reset`, a trusted origin, the session CSRF header and JSON such as `{"ip":"192.0.2.1"}`. Success returns 204, including when there was nothing to clear. A local operator can run `mpcrm iam unblock-ip 192.0.2.1` through the private control socket even when browser sign-in is blocked. Both paths clear the IP series, active ban and escalation stage. Future attempts start at the initial threshold. The reset leaves account cooldowns untouched. PostgreSQL records the prior state and the resetting administrator, or a local operator marker, when an address had state. The public API exposes no reset operation.

### Client address behind a proxy

By default the native daemon uses its TCP peer for login limits. Configure `HTTP_TRUSTED_PROXY` with the IP or hostname of the immediate reverse proxy only if it replaces incoming forwarding headers with a single verified client IP in `X-Forwarded-For`. Headers from any other peer are ignored. If the trusted proxy supplies an ambiguous or missing address, or its configured name cannot be resolved, password sign-in returns 503. Forwarded addresses never authorize a request.

The bundled Compose server trusts the Caddy service named `proxy`. Its development Caddyfile discards any incoming `X-Forwarded-For` and forwards its TCP peer. If another proxy or NAT sits in front of Caddy, multiple clients may therefore share one counter. Configure a verified forwarding chain at the edge before relying on per-client limits in that deployment.

## Browser credentials in Go

The [credential store](../../mp-backend/internal/postgres/account_credentials.go) associates each human User with a verifier, credential version and optional block time. Integration identities use their own key lifecycle. During publication, the initial upgrade moves existing human verifiers out of the protected `User.passwordHash` field and clears that column in one transaction. New registrations leave it empty. Changing field metadata cannot expose the verifier through a record projection. An established installation checks the credential tables against its installation marker before accepting a publication.

The [password service](../../mp-backend/internal/iam/password.go) accepts 14 to 1024 Unicode code points for a new password. It checks the supported Argon2id v19 encoding and parameters before verification. The format uses 19456 KiB, two passes, one lane, a 16-byte salt and a 32-byte result. A shared pool bounds concurrent hashing. Registration and password changes hash outside SQL transactions and recheck eligibility or the observed credential version when writing.

Login reserves both the normalized login and IP address in a short database transaction. A competing attempt for either key receives 429. Password verification runs with no database connection held. A second transaction consumes the reservation, checks the credential version and records the outcome. An expired or superseded reservation cannot publish a result. An abandoned reservation expires after one minute. Resetting an IP invalidates any pending check for that address. The session insert locks and rechecks the verified version so a concurrent password change either prevents issuance or revokes the session.

The following routes are under `/api/web`. They require a trusted origin. Every operation in the table except password reset redemption also requires the current session and its `X-CSRF-Token`. Send passwords, reset keys and options in JSON bodies. These operations reject query strings and idempotency keys.

| POST path | Request and result |
| --- | --- |
| `/iam/session/rotate` | Optional `{"rememberMe":true}`. Returns 200 with a fresh `csrfToken` and replaces the session cookie. Both previous secrets immediately stop working. The original lifetime and renewal policy remain in effect. |
| `/iam/sessions/revoke` | Empty body. Revokes all of the caller's sessions, including the current one. Returns 204 and expires its cookie. |
| `/iam/password/change` | Send `currentPassword` and `newPassword`. The current password check uses the login and IP limits. Success revokes all sessions and returns 204 with an expired cookie. |
| `/admin/iam/accounts/{id}/block` | An administrator sends `{"blocked":true}` or `{"blocked":false}` for another human User. Returns 204. Unblocking requires a new sign-in. |
| `/admin/iam/accounts/{id}/password-reset` | An administrator requests a one-use recovery link for another active human User. Empty body. Returns 201 with `url` and `expiresAt`. |
| `/iam/password/reset` | Send `resetKey` and `newPassword`. A successful redemption consumes the key, replaces the password and revokes existing sessions atomically. Returns 204. Sign in separately. |

Both password login and rotation accept `rememberMe`. Omit it or use `false` for a browser session cookie. With `true`, the browser receives a cookie with the current server-issued expiry. The setting does not extend the configured lifetime. Rotating a cookie requires selecting persistence again.

The recovery URL uses the configured browser origin and the fragment `/reset-password#resetKey=…`. Deliver it privately. The server sends no email and stores only a digest, the administrator's ID and a one-hour deadline. Reissuing a link supersedes the earlier one. Redemption rechecks the issuing administrator's current grant. A password change or a block invalidates outstanding links for the target. Blocking an administrator also withdraws invitations and recovery links they issued.

Password replacement and account blocking revoke existing browser sessions in the same commit. A browser request checks the session digest against PostgreSQL together with the active account, including on a session cache hit. Live sockets recheck the durable session without renewing it. The [session monitor](../ARCHITECTURE.md#durable-browser-sessions) propagates cache invalidations separately.
