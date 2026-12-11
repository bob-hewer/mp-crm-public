// The record command contract is shared by the browser and integration adapters.
package records

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"

	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/iam"
)

var (
	ErrInvalid           = errors.New("invalid record command")
	ErrNotFound          = errors.New("record not found")
	ErrForbidden         = errors.New("record operation is forbidden")
	ErrConflict          = errors.New("record conflict")
	ErrUnavailable       = errors.New("record storage unavailable")
	ErrVersionConflict   = fmt.Errorf("%w: record version changed", ErrConflict)
	ErrReplayKeyConflict = fmt.Errorf("%w: idempotency key already used for a different command", ErrConflict)
)

// MaxRelated bounds newly attached nodes per transaction in both transports and storage.
const MaxRelated = 127

type Row struct {
	Warnings []FieldError   `json:"warnings,omitempty"`
	ID       string         `json:"id"`
	Version  int64          `json:"version"`
	Values   map[string]any `json:"values"`
}
type Node struct {
	Version int64          `json:"version,omitempty"`
	Object  string         `json:"object"`
	ID      string         `json:"id"`
	Values  map[string]any `json:"values"`
}
type Change struct {
	ID      string
	Version int64
	Values  map[string]any
	Related []Node
}
type Repository interface {
	ChangeLink(context.Context, iam.Principal, string, string, string, Ref, bool, int64) (Row, error)
	Draft(context.Context, iam.Principal, string) (string, error)
	List(context.Context, iam.Principal, string, int, int) ([]Row, error)
	Get(context.Context, iam.Principal, string, string) (Row, error)
	Create(context.Context, iam.Principal, string, Change) (Row, error)
	Update(context.Context, iam.Principal, string, string, Change) (Row, error)
	Delete(context.Context, iam.Principal, string, string, int64) error
}

func ValidID(id string) bool { return identity.Valid(id) }
func NewID() string {
	var raw [16]byte
	rand.Read(raw[:])
	raw[6] = raw[6]&15 | 64
	raw[8] = raw[8]&63 | 128
	v := hex.EncodeToString(raw[:])
	return v[:8] + "-" + v[8:12] + "-" + v[12:16] + "-" + v[16:20] + "-" + v[20:]
}
