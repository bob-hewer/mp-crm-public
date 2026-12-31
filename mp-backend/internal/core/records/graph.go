package records

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"reflect"
	"slices"
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

// Record is one editable projection of one identity. The baseline and explicit
// assignments stay separate: writing null to an existing null still validates.
type Record struct {
	catalog            *metadata.Catalog
	ref                Ref
	version            int64
	original, assigned map[string]any
}

func (r *Record) Ref() Ref                    { return r.ref }
func (r *Record) Version() int64              { return r.version }
func (r *Record) IsDraft() bool               { return r.version == 0 }
func (r *Record) Original() map[string]any    { return cloneValues(r.original) }
func (r *Record) Assignments() map[string]any { return cloneValues(r.assigned) }
func (r *Record) Current() map[string]any {
	values := r.Original()
	maps.Copy(values, r.Assignments())
	// A projected title belongs to one target identity. Do not retain it
	// when only its replacement ID is known.
	for key := range r.assigned {
		field, ok := strings.CutSuffix(key, "Id")
		if !ok {
			continue
		}
		if _, ok := r.catalog.RelationBinding(r.ref.Object, field); ok && !reflect.DeepEqual(r.original[key], r.assigned[key]) {
			delete(values, field+"Name")
		}
	}
	return values
}

// effectiveField provides a borrowed view for the field codec. With no
// assignments the baseline can be used directly, as the codec only reads it.
func (r *Record) effectiveField(key string, ft metadata.FieldType) map[string]any {
	if len(r.assigned) == 0 {
		return r.original
	}
	out := make(map[string]any)
	for name := range ft.RecordInputKeys(key) {
		v, exists := r.assigned[name]
		if !exists {
			v, exists = r.original[name]
		}
		if exists {
			out[name] = v
		}
	}
	return out
}

func (r *Record) IsAssigned(key string) bool { _, ok := r.assigned[key]; return ok }
func (r *Record) Changed(key string) bool {
	v, ok := r.assigned[key]
	if !ok {
		return false
	}
	if _, ft, exists := r.catalog.RecordField(r.ref.Object, key); exists && ft.Relation != "" {
		if before, known, err := ReadFieldValue(r.catalog, r.ref.Object, key, r.original); err == nil && known {
			if after, ok, err := ReadFieldValue(r.catalog, r.ref.Object, key, r.effectiveField(key, ft)); err == nil && ok {
				x, y := before.References(), after.References()
				return !slices.Equal(x, y)
			}
		}
	}
	old, found := r.original[key]
	if !found {
		return true
	}
	// The projection may have an int64 where a JSON command has a json.Number.
	a, _ := json.Marshal(v)
	b, _ := json.Marshal(old)
	return !bytes.Equal(a, b)
}
func (r *Record) Assign(values map[string]any) error {
	cloned := map[string]any{}
	for key, v := range values {
		copy, ok := copyJSON(v, 0)
		if !ok {
			return ErrInvalid
		}
		cloned[key] = copy
	}
	maps.Copy(r.assigned, cloned)
	return nil
}
func (r *Record) Revert() { clear(r.assigned) }

func cloneValues(src map[string]any) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k], _ = copyJSON(v, 0)
	}
	return dst
}

// Graph shares the immutable catalog across all its records. It can hold
// incomplete or temporarily invalid drafts without reserving any SQL rows.
// A graph is edited by one caller at a time.
type Graph struct {
	edits     []MembershipEdit
	catalog   *metadata.Catalog
	root      Ref
	rootCount int
	nodes     map[string]*Record
	order     []*Record
}

func NewGraph(c *metadata.Catalog, object string, row Row) (*Graph, error) {
	return NewGraphWithRoots(c, object, row, 1)
}

// NewGraphWithRoots reserves room for the independent roots selected by
// a bulk command. The storage planner still checks access and connectivity
// for every node. The extra capacity cannot grant disconnected writes.
func NewGraphWithRoots(c *metadata.Catalog, object string, row Row, roots int) (*Graph, error) {
	if roots < 1 || roots > MaxRequestRecords {
		return nil, ErrInvalid
	}
	g := &Graph{catalog: c, nodes: map[string]*Record{}, rootCount: roots}
	r, err := g.Track(object, row)
	if err != nil {
		return nil, err
	}
	g.root = r.ref
	return g, nil
}

// CommandGraph restores the identities and explicit assignments of a submitted
// graph. Original persisted values are loaded under authorization when needed.
func CommandGraph(c *metadata.Catalog, root Node, related []Node) (*Graph, error) {
	if !ValidID(root.ID) || len(related) > MaxRelated {
		return nil, ErrInvalid
	}
	g, err := NewGraph(c, root.Object, Row{ID: root.ID, Version: root.Version})
	if err != nil {
		return nil, err
	}
	if err = g.Root().Assign(root.Values); err != nil {
		return nil, err
	}
	for _, n := range related {
		if !ValidID(n.ID) {
			return nil, ErrInvalid
		}
		rec, err := g.Track(n.Object, Row{ID: n.ID, Version: n.Version})
		if err != nil {
			return nil, err
		}
		if err = rec.Assign(n.Values); err != nil {
			return nil, err
		}
	}
	return g, nil
}

func (g *Graph) RootCount() int     { return g.rootCount }
func (g *Graph) Root() *Record      { return g.nodes[g.root.ID] }
func (g *Graph) Revision() string   { return g.catalog.Digest() }
func (g *Graph) Records() []*Record { return slices.Clone(g.order) }
func (g *Graph) Lookup(ref Ref) (*Record, bool) {
	r, ok := g.nodes[ref.ID]
	return r, ok && r.ref == ref
}
func (g *Graph) Draft(object string) (*Record, error) { return g.Track(object, Row{}) }

// Track joins a loaded projection, or creates a draft for version zero.
func (g *Graph) Track(object string, row Row) (*Record, error) {
	if g.catalog == nil || len(g.nodes) >= g.rootCount+MaxRelated || row.Version < 0 {
		return nil, ErrInvalid
	}
	if !g.catalog.HasRecordObject(object) {
		return nil, ErrNotFound
	}
	if row.ID == "" && row.Version == 0 {
		row.ID = NewID()
	}
	if !ValidID(row.ID) || g.nodes[row.ID] != nil || row.Version == 0 && len(row.Values) != 0 {
		return nil, ErrInvalid
	}
	r := &Record{catalog: g.catalog, ref: Ref{Object: object, ID: row.ID}, version: row.Version, original: map[string]any{}, assigned: map[string]any{}}
	for key, v := range row.Values {
		cp, ok := copyJSON(v, 0)
		if !ok {
			return nil, ErrInvalid
		}
		r.original[key] = cp
	}
	g.nodes[row.ID] = r
	g.order = append(g.order, r)
	return r, nil
}
func (g *Graph) Clone() *Graph {
	other := &Graph{edits: slices.Clone(g.edits), catalog: g.catalog, root: g.root, rootCount: g.rootCount, nodes: make(map[string]*Record, len(g.nodes))}
	for _, r := range g.order {
		cp := &Record{catalog: g.catalog, ref: r.ref, version: r.version, original: r.Original(), assigned: r.Assignments()}
		other.nodes[r.ref.ID] = cp
		other.order = append(other.order, cp)
	}
	return other
}

// NormalizeDraftRecord applies the write codecs to a private evaluation graph.
// Keep invalid and incomplete edits intact so preview can report diagnostics
// for just the selected fields. Links are already decoded by the graph.
func (d *CommandDecoder) NormalizeDraftRecord(p access.Principal, r *Record) (Input, error) {
	if d.catalog.Digest() != r.catalog.Digest() {
		return Input{}, ErrConflict
	}
	in, err := d.DecodeDraftValues(p, r.ref, r.assigned, r.IsDraft())
	if len(in.Columns) != 0 {
		if assignErr := r.Assign(in.Columns); assignErr != nil {
			return Input{}, assignErr
		}
	}
	return in, err
}

// Validate evaluates the shared field codecs for the supplied graph. Required
// inverse membership can depend on stored rows and is finalized in the transaction.
func (g *Graph) Validate(p access.Principal) (map[Ref]Input, error) {
	return (&CommandDecoder{catalog: g.catalog}).ValidateGraph(g, p)
}

func (d *CommandDecoder) ValidateGraph(g *Graph, p access.Principal) (map[Ref]Input, error) {
	if d.catalog.Digest() != g.Revision() {
		return nil, ErrConflict
	}
	values := make(map[Ref]Input, len(g.order))
	var problems []error
	for _, r := range g.order {
		in, err := d.decodeCommand(p, r.ref, r.assigned, r.IsDraft(), r.IsDraft())
		if err != nil {
			if !errors.Is(err, ErrInvalid) {
				return nil, err
			}
			problems = append(problems, err)
			continue
		}
		values[r.ref] = in
	}
	if len(problems) > 0 {
		return nil, errors.Join(problems...)
	}
	return values, nil
}

// Revert discards pending scalar and membership edits. Existing tracked
// records keep their loaded baselines. Only the root of a new draft remains.
func (g *Graph) Revert() {
	g.edits = nil
	root := g.Root()
	g.order = slices.DeleteFunc(g.order, func(r *Record) bool {
		r.Revert()
		if r != root && r.IsDraft() {
			delete(g.nodes, r.ref.ID)
			return true
		}
		return false
	})
}

// FieldChanged compares the effective logical value with the loaded baseline,
// including reciprocal or incremental membership edits. Unloaded fields cannot
// establish equality and are considered changed only if assigned.
func (g *Graph) FieldChanged(ref Ref, key string) (bool, error) {
	r, ok := g.Lookup(ref)
	if !ok {
		return false, ErrNotFound
	}
	if _, related := g.catalog.RelationBinding(ref.Object, key); related {
		before, _, err := ReadFieldValue(g.catalog, ref.Object, key, r.original)
		if err != nil {
			return false, err
		}
		now, err := g.Links(ref, key)
		return !slices.Equal(before.References(), now), err
	}
	before, known, err := ReadFieldValue(g.catalog, ref.Object, key, r.original)
	if err != nil {
		return false, err
	}
	now, ok, err := g.Value(ref, key)
	if err != nil {
		return false, err
	}
	return known != ok || !reflect.DeepEqual(before.Items(), now.Items()), nil
}

// GraphRepository returns a refreshed projection for every explicitly edited
// record after commit. A failed or unacknowledged commit leaves the draft intact.
type GraphRepository interface {
	WriteGraph(context.Context, access.Principal, *Graph) (map[Ref]Row, error)
}

func (g *Graph) Save(ctx context.Context, p access.Principal, repo GraphRepository) error {
	rows, err := repo.WriteGraph(ctx, p, g.Clone())
	if err != nil {
		return err
	}
	for _, r := range g.order {
		row, ok := rows[r.ref]
		if !ok || row.ID != r.ref.ID || row.Version < 1 {
			return ErrUnavailable
		}
	}
	// Build additions separately so an inconsistent repository response never
	// partially advances the caller's graph. Preserve existing Record pointers.
	var additions []Ref
	for ref := range rows {
		if _, ok := g.Lookup(ref); !ok {
			additions = append(additions, ref)
		}
	}
	slices.SortFunc(additions, func(a, b Ref) int { return strings.Compare(a.ID, b.ID) })
	var working *Graph
	if len(additions) > 0 {
		working = g.Clone()
	}
	for _, ref := range additions {
		row := rows[ref]
		if row.ID != ref.ID || row.Version < 1 {
			return ErrUnavailable
		}
		if _, err := working.Track(ref.Object, row); err != nil {
			return ErrUnavailable
		}
	}
	for _, ref := range additions {
		r, _ := working.Lookup(ref)
		g.nodes[r.ref.ID] = r
		g.order = append(g.order, r)
	}
	g.edits = nil
	for _, r := range g.order {
		row := rows[r.ref]
		r.original = cloneValues(row.Values)
		r.version = row.Version
		r.Revert()
	}
	return nil
}

// Rules run against a fresh working graph in each transaction attempt.
// BeforeSave must avoid external side effects. Committed is a local notification
// after acknowledged commit only. Durable external delivery requires an outbox.
type GraphRules struct {
	BeforeSave func(context.Context, access.Principal, *Graph) error
	Committed  func(access.Principal, Ref)
}
