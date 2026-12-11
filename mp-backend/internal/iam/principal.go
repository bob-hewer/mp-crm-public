// Package iam defines the identity values exchanged with application services.
// IAM owns browser sessions. Password verification and account provisioning
// will use the CRM object layer. HTTP transports cannot create a trusted identity.
package iam

import "errors"

// ErrInvalidCredential covers unknown, expired and revoked credentials.
var ErrInvalidCredential = errors.New("invalid credential")

// Principal identifies an authenticated account. For API keys the service
// layer must intersect account rights with KeyScopes, even when it is empty.
type Principal struct {
	SubjectID string
	KeyID     string
	KeyScopes []string
}

// Session is server-verified state, local to the current request.
type Session struct {
	Principal Principal
	CSRFToken string
}

// Grant carries newly issued opaque secrets back to the browser adapter.
type Grant struct {
	Token     string
	CSRFToken string
}
