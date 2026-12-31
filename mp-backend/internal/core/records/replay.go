package records

import (
	"context"
	"encoding/json"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

// ReplayCommand identifies a mutation in the authenticated actor's key space.
// The fingerprint covers the complete parsed command, including its endpoint.
type ReplayCommand struct {
	Key, Object, Action string
	ReadRequired        bool
	MinimalPatchReceipt bool
	Fingerprint         [32]byte
}

// MutationResponse contains the public projection accepted by the transaction.
// An empty body represents a successful command with no response content.
type MutationResponse struct {
	Status int
	Body   json.RawMessage
}

// A Mutation runs against the repository and catalog pinned to one database
// transaction. It can be retried after serialization failure and must keep
// all side effects in the supplied repository.
type Mutation func(Repository, *metadata.Catalog) (MutationResponse, error)

type ReplayRepository interface {
	Replay(context.Context, access.Principal, ReplayCommand, Mutation) (MutationResponse, error)
}

func ValidReplayKey(key string) bool {
	if len(key) == 0 || len(key) > 128 {
		return false
	}
	for i := range len(key) {
		if key[i] < 0x20 || key[i] > 0x7e {
			return false
		}
	}
	return true
}
