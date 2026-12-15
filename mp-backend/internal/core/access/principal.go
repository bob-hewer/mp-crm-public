// Package access defines the identity and denial shared by authorization consumers.
package access

import "errors"

// SystemUserID is reserved for the installation actor.
const SystemUserID = "00000000-0000-4000-8000-000000000001"

// ErrInvalidCredential covers unknown, expired and revoked credentials.
var ErrInvalidCredential = errors.New("invalid credential")

var ErrForbidden = errors.New("access denied")

// Principal identifies an authenticated account. When KeyID is set, the
// account's permissions are additionally limited by KeyScopes.
type Principal struct {
	SubjectID string
	KeyID     string
	KeyScopes []string
	// KeyGeneration binds an authenticated request to its token until it
	// acquires the credential lock. Durable jobs run as the identity (zero).
	KeyGeneration int64 `json:"-"`
}

// Membership contains current assignments for an authenticated subject. The
// identity store reads these facts, while the catalog decides what they permit.
type Membership struct {
	Administrator bool
	Groups        []string
	Roles         map[string]bool
}
