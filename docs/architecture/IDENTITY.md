# Identity

The ordinary metadata-backed User record is the public identity. [Identity contracts](../../app/server/src/mp_crm/core/identity/models.py) wrap that record for use by account services. The credential repository owns access to private password hashes. Profile and account administration consult authorized user state and use controlled commands for enabling, blocking and credential changes.

[Invitation and password-reset services](../../app/server/src/mp_crm/core/identity) implement dedicated credential lifecycles. Bootstrap installation creates the first administrator with an email, display name and optional username. Both the normalized username and email identify the same credential. Repeating installation preserves an existing administrator’s identity and password. User and role administration commands own subsequent account changes.

New human account addresses use email-validator without DNS checks. The account
key is trimmed, lowercase ASCII with a dotted domain and an alphabetic suffix.
Punycode stays in ASCII, and the complete address is limited to 254 characters.
The validator rejects special-use domains such as `.test`, reserved domain labels
and invalid IDNA. It also checks the length of the decoded IDNA form. Login and
credential verification accept the syntax used by existing accounts. Profile edits
and acceptance of a pending invitation keep the stored address.
The browser checks basic mailbox shape locally. On submission of a new invitation,
the create command returns failures from the account policy as a localized error
on the email field and the browser keeps the draft for correction.

Virtual identities are also represented as User records. The system actor has a stable application identity. An integration identity has its own role and group assignments and API-key lifecycle, which remain separate from browser password and session management. See [authentication](AUTHENTICATION.md) and [authorization](ACL.md).
