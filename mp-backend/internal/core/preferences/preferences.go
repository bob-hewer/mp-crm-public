// Package preferences owns independently versioned instance and account settings.
package preferences

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
)

type Section string

const (
	Theme        Section = "theme"
	Workspace    Section = "workspace"
	MaxKeys              = 4096
	MaxKeyLength         = 160
	MaxRevision          = 1<<53 - 1
	KeyPattern           = `^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$`
)

var (
	ErrConflict = errors.New("stale preferences")
	ErrInvalid  = errors.New("invalid preferences")
	keyPattern  = regexp.MustCompile(KeyPattern)
)

// Keys are atomic even when dotted. The client owns the meaning of each value.
type Values map[string]json.RawMessage

type Defaults struct {
	FormatVersion int64  `json:"formatVersion"`
	Revision      int64  `json:"revision"`
	Values        Values `json:"values"`
}
type Personal struct {
	Revision int64  `json:"revision"`
	Values   Values `json:"values"`
}

type Snapshot struct {
	Defaults     Defaults
	Personal     Personal
	CanManage    bool
	ACLRevision  int64
	AdminActions map[string][]string
}

func (section Section) Valid() bool { return section == Theme || section == Workspace }

func (v Values) Validate() error {
	if v == nil || len(v) > MaxKeys {
		return ErrInvalid
	}
	for key := range v {
		if len(key) > MaxKeyLength || !keyPattern.MatchString(key) {
			return ErrInvalid
		}
	}
	return nil
}

// CacheKey binds a payload to one committed revision. An empty subject
// identifies the instance defaults. Authorization is never cached.
type CacheKey struct {
	Section   Section
	SubjectID string
	Revision  int64
	Digest    [32]byte
}

type Cache interface {
	Load(ctx context.Context, keys []CacheKey) ([][]byte, error)
	Store(ctx context.Context, keys []CacheKey, values [][]byte) error
}
