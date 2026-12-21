# Identity

The [factory User definition](../../mp-backend/resources/metadata/definition/objects/User.json) gives every CRM actor a record UUID. This ID identifies the actor across profile changes, assignments and audit history. The [IAM principal](../../mp-backend/internal/iam/principal.go) carries a verified subject into each operation. Request bodies cannot choose an acting account by supplying a User ID.

## Account types

| `User.userType` | Identity and authority |
| --- | --- |
| `user` | A human account signs in with a login and password. A [browser session](AUTHENTICATION.md#browser-sign-in) identifies the human. Administrator authority has its own durable grant. |
| `api` | Each [API key](INTEGRATIONS.md#api-key-lifecycle) has a dedicated API User. Integration requests exercise that User's current rights within the key's scopes. It has no password login. |
| `system` | [System](../../mp-backend/internal/iam/system.go) is the installed actor for system operations. It has a stable UUID, self-referencing initial audit links and no login credential. |

The system sets `User.userType`. The manager lists the field with its settings closed. The [factory policy](GO_METADATA.md#factory-protection) permits readers with the corresponding record and field grants to see the account type. The value carries no administrator or membership grant.

Generic record commands cannot create or edit User accounts. [Registration and invitations](../../mp-backend/internal/postgres/accounts.go), profile operations, credential changes and API key management enforce their own rules. A display name can change independently of the login. The [credential store](../../mp-backend/internal/postgres/account_credentials.go) keeps password verifiers separate from visible User values.

A human administrator maintains `Role.users`, `Group.users` and `Group.roles`. A subject receives the union of current direct and group grants. The General role applies only through assignment. A role called Administrator does not confer the separate administrator grant. See [subjects and grants](ACL.md#subjects-and-grants) for membership and resource permissions.

## First administrator

A clean [installation](GO_CLI.md#migrate) publishes the System identity and General role. The [registration service](../../mp-backend/internal/iam/registration.go) permits uninvited setup only while all of these conditions hold.

- The permanent registration seal is open.
- There are no human User records.
- There are no business record identities. The business data check excludes User records and the factory General role.

Keep the endpoint private until the intended operator has completed setup. Anyone who can reach the open registration endpoint and satisfy the registration requirements can claim the first administrator slot.

`GET /api/web/iam/auth` reports the [browser entry state](AUTHENTICATION.md#browser-sign-in). `GET /api/web/iam/register` returns `{"firstAdminAvailable":true}` while setup is open. Both are hints. Neither reserves a slot.

Send `POST /api/web/iam/register` with the trusted browser origin and a JSON object containing `name`, `email`, `login` and `password`. Use a full display name, an email address and a separate username. The display name follows the [profile rules](AUTHENTICATION.md#browser-profile-and-invitations-in-go). Omit `invitationKey` for first setup. The server checks availability before password hashing and again while holding the installation lock. Account creation, the initial administrator grant and closing registration commit together. A concurrent registration must pass the same checks. Deleting users or business data does not reopen a sealed installation.

For invited registration, include `invitationKey` from the [invitation link](AUTHENTICATION.md#browser-profile-and-invitations-in-go) and the four fields. The [invitation preview](AUTHENTICATION.md#browser-profile-and-invitations-in-go) identifies the fixed value. The server verifies it before hashing and again when redeeming the key. Supplying the key always selects invitation redemption. The single-use invitation and the new human account commit together. Neither the inviter nor the recipient can use the registration body to select roles or administrator privileges.

Success returns 201 with an empty body and no session cookie. The [React client](CLIENT_RUNTIME.md#entry-and-navigation) then starts the [normal sign-in exchange](AUTHENTICATION.md#browser-sign-in) automatically. Registration stays committed if that exchange fails. Invalid input returns 400 `invalid_registration`. A username or address conflict returns 409 `registration_conflict`. A `field` value identifies the affected input where possible. Missing or rejected invitations return 403. Unavailable registration state returns 503. The registration handler never relies on an existing session or a login challenge.

Existing API clients that supply only `login` and `password` retain the single-identifier operation. An optional invitation still binds that identifier. The normalized login supplies the display name for these accounts. An address login also supplies the email. Providing either profile property requires both. The browser always sends the complete profile.

## Administrator changes

An active human administrator can read another human's grant or their own through `GET /api/web/admin/iam/accounts/{id}/administrator`. The response contains the boolean `administrator` and the current `aclRevision`. After confirmation, send the desired value and the observed revision to the same URL with `PUT` and the session CSRF token. The server returns 204 on success. A 409 response with `acl_conflict` requires a fresh read before another confirmation. A 409 with `last_administrator` means there is no other active administrator. API and System users cannot receive the grant.

The [grant transaction](../../mp-backend/internal/postgres/administrator.go) serializes decisions on the ACL revision and locks the active caller's grant. Self-removal requires a second active human administrator whose grant and credentials stay locked until commit. Removal withdraws outstanding [account approvals](AUTHENTICATION.md#browser-credentials-in-go) issued by that administrator and rechecks [task assignments](GO_TASKS.md#visibility-and-assignments) with their remaining rights. The ACL revision, grant, assignment changes and history commit together. Live clients refresh their permissions after commit.

## Login names

The [normalizer](../../mp-backend/internal/iam/password.go) trims surrounding whitespace, requires ASCII input after trimming and converts letters to lowercase. A profile has a unique username and a unique email address. Submit either as `login` for password sign-in. Both resolve to the same User ID and use the same password and account limit.

- **Username** of 8 to 254 characters. Start with a letter, then use letters, digits, periods or underscores. The normalized form matches `^[a-z][a-z0-9._]{7,253}$`.
- **Email address** of up to 254 bytes. The local part uses nonempty dot-separated ASCII atoms. The domain needs at least two labels, valid DNS label syntax and an alphabetic suffix of 2 to 63 letters. The suffixes `arpa`, `invalid`, `local`, `localhost`, `onion` and `test` are reserved. An ASCII representation of an internationalized domain must round-trip through IDNA. The address with the decoded domain must also fit in 254 UTF-8 bytes.

The server checks syntax without DNS lookups. The published `User` holds the display name and login. The [private IAM store](../../mp-backend/internal/postgres/account_credentials.go) holds the normalized email under a unique constraint. It is returned in the caller’s own profile and stays out of generic User projections and history. Migration preserves existing logins and account IDs. Existing address logins populate the address column. Where an address already serves as a login or display name, it retains the visibility of that field. Existing username-only accounts keep their username without an invented address. Editing the [profile](AUTHENTICATION.md#browser-profile-and-invitations-in-go) changes the display name only. See [password requirements](AUTHENTICATION.md#browser-credentials-in-go) and [sign-in limits](AUTHENTICATION.md#password-sign-in-limits-in-go).
