# Authentication

The [browser API](API.md#browser-entry-point) uses a session for a [human account](IDENTITY.md#account-types). The [integration API](INTEGRATIONS.md) accepts a scoped Bearer key. Each operation separately checks [authorization](ACL.md). The [operator CLI](GO_CLI.md) uses the local operating system account and private control socket.

## Browser sign-in

Use the following routes under `/api/web`. The [entry handler](../../mp-backend/internal/api/web/auth.go) selects the initial screen. The [session handler](../../mp-backend/internal/api/web/session.go) owns the login challenge, credential exchange and session cookie.

| Request | Browser behavior |
| --- | --- |
| `GET /iam/auth` | Read `state`. For `setup_required` proceed to [registration](IDENTITY.md#first-administrator). For `login_required` begin a password login. Only `authenticated` includes `subjectId` and `csrfToken`. Anonymous responses can carry [public translations](CLIENT_RUNTIME.md#entry-forms). No redirect or cookie is issued. |
| `GET /iam/entry-messages` | Read the optional public `messageOverrides` by locale and message ID on invitation and recovery links. This request skips session and registration checks. |
| `POST /iam/login/challenge` | Send an empty request with the trusted origin. Store the challenge cookie and read `csrfToken` from the 200 JSON response. |
| `POST /iam/login` | Send the challenge cookie and its token in `X-CSRF-Token`. The JSON body contains `login` (username or email address), `password` and optional `rememberMe`. On 200 the server expires the challenge cookie, sets the session cookie and returns a fresh session `csrfToken`. |
| `GET /iam/session` | A valid session returns `subjectId` and `csrfToken`. An absent, expired or revoked login returns 401. |
| `POST /iam/logout` | Send the session cookie and session CSRF token. Success revokes the current login, expires its cookie and returns 204. |

A [login challenge](../../mp-backend/internal/iam/password_login.go) expires after five minutes. It lives in the application process. A password attempt consumes it before credential verification, including when the password is wrong. Obtain a fresh challenge after rejection or after the application services restart. Missing or mismatched challenge credentials can return 403 `invalid_csrf`. Follow the [sign-in limits](#password-sign-in-limits-in-go) for 401 and 429.

During a [trusted origin change](../ARCHITECTURE.md#installation-variables), the proposed address always offers a fresh login. Only administrator sign-in through that address can complete the change. The old tab retains read access to its authentication state and installation progress while confirmation is pending.

When the browser has a valid session, reading `/iam/auth` or `/iam/session` records activity under the [session renewal policy](../ARCHITECTURE.md#durable-browser-sessions). Treat 503 `iam_unavailable` as an unavailable service. It gives no evidence that registration is open or that the user has signed out.

## Request protection

The [browser router](../../mp-backend/internal/api/web/router.go) rejects any `Authorization` header on an operation, including when a valid cookie is present. Cookies are host-only, HttpOnly, SameSite=Lax and scoped to `/`. Names include a suffix derived from the exact configured origin, since browsers share cookies across ports. With HTTPS the names use the `__Host-` prefix and cookies are Secure. Send exactly one cookie of the required name. Separate untrusted deployments by hostname.

- Requests other than GET and HEAD require the exact trusted `Origin`. If the header is absent, the server can use the origin of a valid `Referer`. An explicit untrusted or null origin fails. Forwarded addresses do not determine origin.
- A session-authenticated change requires a single `X-CSRF-Token` holding the session token. This also applies to read-only POST requests such as searches. Login uses its own challenge token. Registration, invitation preview, challenge issuance and password reset redemption require the trusted source without a session token.
- An OPTIONS preflight checks the exact origin, known route and allowed method before invoking IAM. Allowed request headers are `Content-Type`, `X-CSRF-Token` and `Idempotency-Key`, plus `If-None-Match` for GET and `Prefer` for [deleting a single relation member](RECORDS.md#atomic-membership-edits). A successful preflight grants no application privileges.
- [WebSocket subscriptions](LIVE_UPDATES.md#go-browser-protocol) require the exact Origin, the session cookie and a CSRF token in the initial message. Keep the token out of the URL.

Configure [`HTTP_TRUSTED_ORIGIN`](../../mp-backend/README.md#environment-variables) for the actual external HTTP or HTTPS origin if it differs from the default hostname and published port. A dynamically assigned port without an explicit trusted origin disables browser mutations. Browser responses default to `Cache-Control: no-store`.

## Browser profile and invitations in Go

The [profile adapter](../../mp-backend/internal/api/web/profile.go) operates on an active human browser session. Send the session cookie. For these JSON mutations include the trusted Origin, `X-CSRF-Token` and `Content-Type: application/json`. These operations reject API keys and do not accept a target user, role selection, query parameters or an idempotency key. Responses are marked `no-store`.

| Browser operation | Input and result |
| --- | --- |
| `GET /api/web/profile` | Returns `subjectId`, normalized `login`, display `name`, `email` when present and current User record `version`. |
| `PUT /api/web/profile` | Send `{"name":"Dana Kim","version":4}`. Success returns the same projection with the accepted name and version. |
| `POST /api/web/admin/iam/invitations` | An administrator sends `{"login":"dana@example.com"}`. HTTP 201 returns `login`, UTC `expiresAt` and a confidential registration `url`. |

The [profile avatar](GO_ATTACHMENTS.md#images-and-avatars) has its own resource. Only the display name is editable through this profile operation. The server trims surrounding whitespace and rejects control characters, empty names and names longer than 255 Unicode code points. A stale version returns HTTP 409 with `profile_conflict`. Refresh the profile before resubmitting. Membership changes can also advance the User version. Saving the current name at the correct version has no side effects. A real change updates the [User record](../../mp-backend/internal/postgres/profile.go), audit attributes, history and dependent calculations in the same transaction. Credentials and memberships remain untouched.

Invitation issuance checks the current administrator grant again inside the database transaction. The target follows the same login normalization as registration. An invalid login returns HTTP 400, an existing account returns HTTP 409 and a non-administrator receives HTTP 403. The browser operation uses a fixed lifetime of 24 hours. Neither lifetime nor privileges are selected by the request.

The response URL uses the configured browser origin and the form `/register#invitationKey=…`. Deliver the link privately. No email is sent. The URL is available only in the creation response. The database retains the target, a digest and expiry.

For an invitation preview, send the fragment value as `invitationKey` in a JSON POST to `/api/web/iam/invitations/preview` with the trusted origin. No sign-in is required. An active invitation returns 200 with the fixed `email` or, for a username invitation, the fixed `login`. Invalid, expired and redeemed keys return 403 `invalid_invitation`. A preview never consumes the key.

Send the same key in the [registration request](IDENTITY.md#first-administrator). Registration consumes the bound key in the transaction that creates the ordinary human account. Failed registration leaves a valid invitation usable until expiry. Once registration commits, failure of the [automatic sign-in](CLIENT_RUNTIME.md#entry-and-navigation) cannot restore the invitation. See [login names](IDENTITY.md#login-names) for accepted usernames and email addresses. Expired invitations cannot be redeemed and are removed on later successful issuance.

## Password sign-in limits in Go

The browser password endpoint counts consecutive failed credential checks independently for each account across addresses and for each client IP across accounts. Username and email share a single account counter keyed by the canonical login. Unknown logins follow the same rules. A credential submission with an invalid login name still counts against its IP. Requests rejected before credential verification, including attempts during a ban, do not advance a counter or extend a deadline. An existing session and an integration key remain usable.

| Optional setting | Consecutive failures by default | Effect of reaching the threshold |
| --- | ---: | --- |
| `LOGIN_ACCOUNT_ATTEMPTS` | 10 | Block this login for 10 minutes from the last failure. The next series starts after the cooldown. |
| `LOGIN_IP_INITIAL_ATTEMPTS` | 100 | Block this IP for one hour from the last failure. |
| `LOGIN_IP_AFTER_HOUR_ATTEMPTS` | 5 | Once the hourly ban has expired, block this IP for 24 hours on reaching this threshold. |
| `LOGIN_IP_AFTER_DAY_ATTEMPTS` | 5 | Once the daily ban has expired, block this IP until a manual reset. |

Each threshold accepts a positive integer up to 2147483647. Omit any of the four to keep its default. The durations are fixed. In [System → Environment variables](../ARCHITECTURE.md#installation-variables), saving or resetting a threshold triggers a checked restart. Existing bans keep their deadlines. The new thresholds apply at the next failed credential check.

There is no observation window. A successful credential check clears the current series for its login and IP. An IP that has already served a ban stays at its current escalation stage. PostgreSQL retains the counters and stages across restarts. An unfinished series, including one for an unknown login, can therefore occupy a row indefinitely. Account keys are stored as digests. The [store](../../mp-backend/internal/postgres/login_guard.go) serializes each credential check with competing changes for that IP and login. A busy check can be retried without advancing a counter. Backend unavailability and exhausted server capacity can return 503.

`POST /api/web/iam/login` returns HTTP 401 with `{"error":"unauthorized"}` for rejected credentials when no restriction takes effect. After a counted failure, the server takes the smallest number of remaining attempts across applicable limits. If that number is between 1 and 5 inclusive, the response includes it as an integer, for example `{"error":"unauthorized","remainingAttempts":5}`. The server omits the field above five and when the rejection did not count. The browser should use the latest response because another request can change the count.

Both `POST /api/web/iam/login` and `POST /api/web/iam/login/challenge` can return HTTP 429. The response never identifies the counter, client address, login or existence of an account. The same formats apply to unknown logins.

| HTTP 429 response body | Meaning |
| --- | --- |
| `{"error":"too_many_login_attempts","retryAfterSeconds":42}` | A temporary restriction is active. The server rounds the remaining duration up to a positive whole number of seconds and sends the same value in the `Retry-After` header. |
| `{"error":"too_many_login_attempts","requiresManualReset":true}` | There is no automatic expiry. An administrator or local operator must reset the restriction. |
| `{"error":"too_many_login_attempts"}` | A concurrent check or busy challenge prevented this attempt. There is no countdown. |

Only the temporary response includes `Retry-After`. The two optional fields never appear together. The [browser contract](../../mp-backend/tools/webopenapi/account_credentials.go) defines the response schemas.

A signed-in human administrator can clear one address with `POST /api/web/admin/iam/login-ip/reset`, a trusted origin, the session CSRF header and JSON such as `{"ip":"192.0.2.1"}`. Success returns 204, including when there was nothing to clear. A local operator can run [`mpcrm iam unblock-ip 192.0.2.1`](GO_CLI.md#iam-unblock-ip) through the private control socket even when browser sign-in is blocked. Both paths clear the IP series, active ban and escalation stage. Future attempts start at the initial threshold. The reset leaves account cooldowns untouched. PostgreSQL records the prior state and the resetting administrator, or a local operator marker, when an address had state. The public API exposes no reset operation.

### Client address behind a proxy

By default the native daemon uses its TCP peer for login limits. Configure `HTTP_TRUSTED_PROXY` with the IP or hostname of the immediate reverse proxy only if it replaces incoming forwarding headers with a single verified client IP in `X-Forwarded-For`. Headers from any other peer are ignored. If the trusted proxy supplies an ambiguous or missing address, or its configured name cannot be resolved, password sign-in returns 503. Forwarded addresses never authorize a request.

To replace `HTTP_TRUSTED_PROXY` in **System → Environment variables**, open CRM through the prepared proxy and save the hostname or IP of that immediate peer. CRM checks that the address matches the submitting connection and the header contains exactly one valid IP. An unresolved hostname, a mismatched peer or a missing or invalid header rejects the batch. The operator must ensure the proxy replaces any unverified headers. **Use direct peer** sets an empty override and ignores forwarded addresses, which can place multiple users behind a proxy under one IP limit. **Use original source** restores the startup policy. That policy may trust a different prepared route and use the TCP peer on this one. CRM never changes the external proxy.

The bundled Compose server trusts the Caddy service named `proxy`. Its development Caddyfile discards any incoming `X-Forwarded-For` and forwards its TCP peer. If another proxy or NAT sits in front of Caddy, multiple clients may therefore share one counter. Configure a verified forwarding chain at the edge before relying on per-client limits in that deployment.

## Browser credentials in Go

The [credential store](../../mp-backend/internal/postgres/account_credentials.go) associates each human User with a verifier, credential version and optional block time. [API users](INTEGRATIONS.md#api-key-lifecycle) authenticate with keys. Registration stores the human verifier in the credential store and leaves `User.passwordHash` empty. Changing field metadata cannot expose the verifier through a record projection. An established installation checks the credential tables against its installation marker before accepting a publication.

The [password service](../../mp-backend/internal/iam/password.go) accepts 14 to 1,024 Unicode code points in valid UTF-8 for a new password, with a 4,096-byte limit. It checks the supported Argon2id v19 encoding and parameters before verification. The format uses 19456 KiB, two passes, one lane, a 16-byte salt and a 32-byte result. A shared pool bounds concurrent hashing. Registration and password changes hash outside SQL transactions and recheck eligibility or the observed credential version when writing.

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

The recovery URL uses the configured browser origin and the fragment `/reset-password#resetKey=…`. Deliver it privately. The server sends no email and stores only a digest, the administrator's ID and a one-hour deadline. Reissuing a link supersedes the earlier one. Redemption rechecks the issuing administrator's current grant. A password change or a block invalidates outstanding links for the target. Blocking an administrator or [removing their grant](IDENTITY.md#administrator-changes) also withdraws invitations and recovery links they issued. Restoring access leaves those links invalid.

In [Users and access](RECORD_VIEWS.md#users-and-access), an administrator selects **Invitation** on the Users tab to open the [Accounts dialog](../../mp-frontend/src/workspace/Accounts.tsx) and issue an invitation for an email address. Before requesting a recovery link, blocking or unblocking an account, it resolves the exact normalized login through the User record query. Opening the dialog from another User's row menu or card supplies that record's UUID directly. Selecting your own login directs you to change your password in Profile. Both paths display the person's name and login and wait for explicit confirmation. The IAM endpoint checks the administrator and the target account. Unblocking an account leaves [IP restrictions](#password-sign-in-limits-in-go) unchanged.

The dialog checks the returned origin, route, fragment and expiry before displaying a one-use URL and its local expiry time. It keeps the result only while open, outside the query cache and browser history. The administrator can copy the URL explicitly. A lost response requires another explicit request.

Password replacement and account blocking revoke existing browser sessions in the same commit. A browser request checks the session digest against PostgreSQL together with the active account, including on a session cache hit. Live sockets recheck the durable session without renewing it. The [session monitor](../ARCHITECTURE.md#durable-browser-sessions) propagates cache invalidations separately.
