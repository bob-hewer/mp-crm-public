// Package access defines the identity and denial shared by authorization consumers.
package access

import "errors"

// ErrInvalidCredential covers unknown, expired and revoked credentials.
var ErrInvalidCredential = errors.New("invalid credential")

var ErrForbidden = errors.New("access denied")

// Principal identifies an authenticated account. When KeyID is set, the
// account's permissions are additionally limited by KeyScopes.
type Principal struct {
	SubjectID string
	KeyID     string
	KeyScopes []string
}

// Membership contains current assignments for an authenticated subject. The
// identity store reads these facts, while the catalog decides what they permit.
type Membership struct {
	Administrator bool
	Groups        []string
	Roles         map[string]bool
}
