package iam

import (
	"time"

	"mpcrm/internal/core/access"
)

// ErrInvalidCredential covers unknown, expired and revoked credentials.
var ErrInvalidCredential = access.ErrInvalidCredential

// Principal is the trusted subject issued by IAM and consumed by access checks.
type Principal = access.Principal

// Session is server-verified state, local to the current request.
type Session struct {
	Principal Principal
	CSRFToken string
}

// Grant carries newly issued opaque secrets back to the browser adapter.
type Grant struct {
	Token     string
	CSRFToken string
	ExpiresAt time.Time
}
