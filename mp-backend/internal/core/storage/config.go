package storage

import "context"

// Config describes a private provider connection. Only public connection
// identifiers, names and adapter types may be returned to an administrator.
type Config struct {
	OAuth   bool              `json:"oauth,omitempty"`
	Type    string            `json:"type"`
	Root    string            `json:"root"`
	Options map[string]string `json:"options"`
}

// ConfigRules encapsulates the credential and destination rules of the concrete
// providers. Prepare may verify an account with the provider before a database
// transaction. The other operations work on prepared configurations offline.
type ConfigRules interface {
	Prepare(context.Context, Config) (Config, error)
	Validate(Config) error
	Destination(Config) string
	SameCredentialTarget(old, next Config) bool
}
