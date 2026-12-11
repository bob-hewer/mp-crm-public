// Package drafts holds unsaved record assignments for one authenticated owner.
// It does not authenticate, authorize, calculate fields or write business rows.
package drafts

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"time"
	"unicode/utf8"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// TTL is renewed on each successful draft access.
const TTL = 24 * time.Hour

// MaxGraphBytes bounds the serialized graph accepted by draft validation.
const MaxGraphBytes = 1 << 20

// Owner derives exclusively from authenticated identity. Web sessions of one
// subject may resume the same draft. Each integration key has its own scope.
type Owner struct{ scope string }

// Scope is the opaque storage namespace of this authenticated owner.
func (o Owner) Scope() string { return o.scope }

func ForPrincipal(p access.Principal) Owner {
	if !records.ValidID(p.SubjectID) {
		return Owner{}
	}
	transport := "web"
	if p.KeyID != "" {
		transport = "v1"
	}
	raw, _ := json.Marshal([3]string{transport, p.SubjectID, p.KeyID})
	h := sha256.Sum256(raw)
	return Owner{scope: hex.EncodeToString(h[:])}
}

type Snapshot struct {
	ID        string         `json:"id"`
	Revision  int64          `json:"revision"`
	Root      records.Node   `json:"root"`
	Related   []records.Node `json:"related,omitempty"`
	ExpiresAt time.Time      `json:"expiresAt"`
}
type Patch = records.DraftPatch
type Frozen struct {
	Snapshot
	Owner Owner
	Token string
}
type Outcome uint8

const (
	Unknown Outcome = iota
	Committed
	RolledBack
)

var ErrRevision = fmt.Errorf("%w: draft revision changed", records.ErrVersionConflict)
var ErrFrozen = fmt.Errorf("%w: draft commit in progress", records.ErrConflict)

type Store interface {
	Allocate(ctx context.Context, o Owner, object, idempotencyKey string) (Snapshot, error)
	Get(ctx context.Context, o Owner, ref records.Ref) (Snapshot, error)
	CommitPatch(ctx context.Context, o Owner, candidate PreparedPatch) error
	Discard(ctx context.Context, o Owner, ref records.Ref, expected int64) error
	BeginCommit(ctx context.Context, o Owner, ref records.Ref, expected int64) (Frozen, error)
	CheckCommit(ctx context.Context, f Frozen) error
	FinishCommit(ctx context.Context, f Frozen, outcome Outcome) error
}

// PreparedPatch binds the serialized candidate to the source draft and its
// revision. Only a structurally validated patch can produce a writable body.
type PreparedPatch struct {
	ref      records.Ref
	expected int64
	body     string
}

func (p PreparedPatch) Ref() records.Ref        { return p.ref }
func (p PreparedPatch) ExpectedRevision() int64 { return p.expected }
func (p PreparedPatch) Body() string            { return p.body }

func PreparePatch(before Snapshot, delta Patch) (Snapshot, PreparedPatch, error) {
	next, err := Proposed(before, delta)
	if err != nil {
		return Snapshot{}, PreparedPatch{}, err
	}
	next.ExpiresAt = time.Time{} // Redis owns expiry.
	body, err := json.Marshal(next)
	if err != nil {
		return Snapshot{}, PreparedPatch{}, records.ErrInvalid
	}
	ref := records.Ref{Object: next.Root.Object, ID: next.ID}
	return next, PreparedPatch{ref: ref, expected: before.Revision, body: string(body)}, nil
}

// Proposed computes the exact candidate used by Patch. Callers may authorize
// and preview it before a revision-checked write. Omission retains a previous
// assignment. Explicit null remains an assignment, including on related nodes.
func Proposed(s Snapshot, delta Patch) (Snapshot, error) {
	if !records.ValidID(s.ID) || s.ID != s.Root.ID || !metadata.ValidObjectKey(s.Root.Object) || s.Root.Version != 0 || s.Revision < 1 || s.Revision >= records.MaxSafeInteger {
		return Snapshot{}, records.ErrInvalid
	}
	if len(s.Related) > records.MaxRelated || len(delta.Related) > records.MaxRelated || len(delta.RemoveRelated) > records.MaxRelated {
		return Snapshot{}, records.ErrInvalid
	}
	candidate := s
	var err error
	if candidate.Root.Values, err = mergeValues(s.Root.Values, delta.Values); err != nil {
		return Snapshot{}, err
	}
	candidate.Related = make([]records.Node, 0, len(s.Related))
	index := map[string]int{}
	valid := func(n records.Node) bool {
		return n.ID != s.ID && records.ValidID(n.ID) && metadata.ValidObjectKey(n.Object) && n.Version >= 0 && n.Version <= records.MaxSafeInteger
	}
	removed := map[string]bool{}
	for _, id := range delta.RemoveRelated {
		if !records.ValidID(id) || id == s.ID || removed[id] {
			return Snapshot{}, records.ErrInvalid
		}
		removed[id] = true
	}
	existing := map[string]bool{}
	for _, n := range s.Related {
		if existing[n.ID] || !valid(n) {
			return Snapshot{}, records.ErrInvalid
		}
		existing[n.ID] = true
		if removed[n.ID] {
			continue
		}
		n.Values, err = mergeValues(nil, n.Values)
		if err != nil {
			return Snapshot{}, err
		}
		index[n.ID] = len(candidate.Related)
		candidate.Related = append(candidate.Related, n)
	}
	for id := range removed {
		if !existing[id] {
			return Snapshot{}, records.ErrInvalid
		}
	}
	seen := map[string]bool{}
	for _, n := range delta.Related {
		if !valid(n) || seen[n.ID] || removed[n.ID] {
			return Snapshot{}, records.ErrInvalid
		}
		seen[n.ID] = true
		if i, ok := index[n.ID]; ok {
			old := &candidate.Related[i]
			if old.Object != n.Object || old.Version == 0 && n.Version != 0 {
				return Snapshot{}, records.ErrInvalid
			}
			// A positive version explicitly reconciles an existing row. The
			// service validates it against the current row before writing.
			if n.Version != 0 {
				old.Version = n.Version
			}
			old.Values, err = mergeValues(old.Values, n.Values)
			if err != nil {
				return Snapshot{}, err
			}
		} else {
			if len(candidate.Related) == records.MaxRelated {
				return Snapshot{}, records.ErrInvalid
			}
			n.Values, err = mergeValues(nil, n.Values)
			if err != nil {
				return Snapshot{}, err
			}
			candidate.Related = append(candidate.Related, n)
		}
	}
	candidate.Revision++
	raw, err := json.Marshal(struct {
		Root    records.Node   `json:"root"`
		Related []records.Node `json:"related,omitempty"`
	}{candidate.Root, candidate.Related})
	if err != nil || len(raw) > MaxGraphBytes {
		return Snapshot{}, records.ErrInvalid
	}
	return candidate, nil
}

func mergeValues(old, delta map[string]any) (map[string]any, error) {
	merged := make(map[string]any, len(old)+len(delta))
	maps.Copy(merged, old)
	maps.Copy(merged, delta)
	if !isJSONInput(merged, 0) {
		return nil, records.ErrInvalid
	}
	raw, err := json.Marshal(merged)
	if err != nil || len(raw) > MaxGraphBytes {
		return nil, records.ErrInvalid
	}
	detached, err := jsonutil.ParseObject(raw)
	if err != nil {
		return nil, records.ErrInvalid
	}
	return detached, nil
}

// Only parsed JSON data may enter the cache. In particular json.Marshal on
// an arbitrary application struct could serialize credentials or a principal.
func isJSONInput(v any, depth int) bool {
	switch x := v.(type) {
	case nil, bool, json.Number, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64:
		return true
	case string:
		return utf8.ValidString(x)
	case map[string]any:
		if depth >= jsonutil.MaxDepth {
			return false
		}
		for k, member := range x {
			if !utf8.ValidString(k) || !isJSONInput(member, depth+1) {
				return false
			}
		}
		return true
	case []any:
		if depth >= jsonutil.MaxDepth {
			return false
		}
		for _, member := range x {
			if !isJSONInput(member, depth+1) {
				return false
			}
		}
		return true
	default:
		return false
	}
}
