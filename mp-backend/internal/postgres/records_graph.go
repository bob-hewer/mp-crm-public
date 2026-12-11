package postgres

import (
	"context"
	"errors"
	"fmt"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type plannedRecord struct {
	ref    records.Ref
	create bool
	data   records.Input
}
type endpoint struct {
	anchor records.Ref
	field  string
}
type edge struct {
	owner  endpoint
	target records.Ref
}

// Each assignment is a replacement of one logical endpoint. Compile both
// directions to the owning FK or edge table and verify each supplied endpoint
// again against the final graph. No traversal commits intermediate rows.
type recordGraph struct {
	t       *recordTx
	root    records.Ref
	nodes   map[string]*plannedRecord
	scopes  map[endpoint][]records.Ref
	single  map[endpoint]records.Ref
	edges   map[edge]bool
	changed map[records.Ref]bool
}

func (t *recordTx) newGraph(root records.Ref) *recordGraph {
	return &recordGraph{t, root, map[string]*plannedRecord{}, map[endpoint][]records.Ref{}, map[endpoint]records.Ref{}, map[edge]bool{}, map[records.Ref]bool{}}
}
func (t *recordTx) requireActive(ref records.Ref) error {
	var found bool
	err := t.QueryRow(t.ctx, "SELECT EXISTS(SELECT FROM "+objectTable(ref.Object)+" o JOIN "+accountIdentities+" i ON i.id=o.id AND i.object_key=$2 LEFT JOIN "+lifecycle+" l ON l.id=o.id WHERE o.id=$1 AND "+activeClause(ref.Object)+")", ref.ID, ref.Object).Scan(&found)
	if err != nil {
		return err
	}
	if !found {
		return records.ErrNotFound
	}
	return nil
}

func (r *RecordRepository) Create(ctx context.Context, p iam.Principal, obj string, cmd records.Change) (records.Row, error) {
	if cmd.Version != 0 {
		return records.Row{}, records.ErrInvalid
	}
	if cmd.ID == "" {
		cmd.ID = records.NewID()
	}
	return r.save(ctx, p, records.Ref{Object: obj, ID: cmd.ID}, cmd, true)
}
func (r *RecordRepository) Update(ctx context.Context, p iam.Principal, obj, id string, cmd records.Change) (records.Row, error) {
	if cmd.ID != "" || cmd.Version < 1 {
		return records.Row{}, records.ErrInvalid
	}
	return r.save(ctx, p, records.Ref{Object: obj, ID: id}, cmd, false)
}
func (r *RecordRepository) save(ctx context.Context, p iam.Principal, root records.Ref, cmd records.Change, create bool) (records.Row, error) {
	if !records.ValidID(root.ID) || len(cmd.Related) > records.MaxRelated {
		return records.Row{}, records.ErrInvalid
	}
	var row records.Row
	err := r.run(ctx, p, func(t *recordTx) error {
		g := t.newGraph(root)
		add := func(ref records.Ref, values map[string]any, isNew bool) error {
			if !records.ValidID(ref.ID) || g.nodes[ref.ID] != nil {
				return fmt.Errorf("%w: invalid or repeated draft identity", records.ErrInvalid)
			}
			act := "update"
			if isNew {
				act = "create"
			}
			if err := t.allow(ref.Object, act); err != nil {
				return err
			}
			data, err := records.DecodeValues(t.cat, t.actor, ref.Object, values, isNew)
			if err != nil {
				var detail *records.FieldError
				if errors.As(err, &detail) {
					detail.Object = ref.Object
					detail.ID = ref.ID
				}
				return err
			}
			if err := t.checkFields(ref.Object, t.decisions[ref.Object], act, anyScope, t.writtenFields(ref.Object, data)); err != nil {
				return err
			}
			g.nodes[ref.ID] = &plannedRecord{ref, isNew, data}
			g.changed[ref] = true
			return nil
		}
		if !create {
			if err := t.checkAccess(root, "update", nil); err != nil {
				return err
			}
		}
		if err := add(root, cmd.Values, create); err != nil {
			return err
		}
		if !create {
			if err := t.checkAccess(root, "update", t.writtenFields(root.Object, g.nodes[root.ID].data)); err != nil {
				return err
			}
			if err := t.checkVersion(root, cmd.Version); err != nil {
				return err
			}
		}
		for _, n := range cmd.Related {
			if err := add(records.Ref{Object: n.Object, ID: n.ID}, n.Values, true); err != nil {
				return err
			}
		}
		if err := g.prepare(); err != nil {
			return err
		}
		if err := g.write(); err != nil {
			return err
		}
		var err error
		row, err = t.read(root)
		return err
	})
	if err != nil {
		return records.Row{}, err
	}
	return row, nil
}

func (g *recordGraph) prepare() error {
	neighbors := map[string][]string{}
	total := 0
	for _, id := range sortedKeys(g.nodes) {
		node := g.nodes[id]
		for _, key := range sortedKeys(node.data.Relations) {
			wanted := node.data.Relations[key]
			total += len(wanted)
			if total > 2048 {
				return records.ErrInvalid
			}
			owner := endpoint{node.ref, key}
			g.scopes[owner] = wanted
			var before []records.Ref
			if !node.create {
				var err error
				before, err = g.t.members(node.ref, key)
				if err != nil {
					return err
				}
			}
			prev, after := map[records.Ref]bool{}, map[records.Ref]bool{}
			for _, r := range before {
				prev[r] = true
			}
			for _, r := range wanted {
				if after[r] {
					return records.ErrInvalid
				}
				after[r] = true
				if err := g.t.allow(r.Object, "read"); err != nil {
					return err
				}
				if inGraph := g.nodes[r.ID]; inGraph != nil {
					if inGraph.ref != r {
						return records.ErrInvalid
					}
					neighbors[id] = append(neighbors[id], r.ID)
					neighbors[r.ID] = append(neighbors[r.ID], id)
				} else if err := g.t.readableTarget(r); err != nil {
					return err
				}
			}
			for _, r := range before {
				if !after[r] {
					if err := g.edit(owner, r, false); err != nil {
						return err
					}
				}
			}
			for _, r := range wanted {
				if !prev[r] {
					if err := g.edit(owner, r, true); err != nil {
						return err
					}
				}
			}
		}
	}
	seen := map[string]bool{g.root.ID: true}
	work := []string{g.root.ID}
	for len(work) > 0 {
		id := work[0]
		work = work[1:]
		for _, conn := range neighbors[id] {
			if !seen[conn] {
				seen[conn] = true
				work = append(work, conn)
			}
		}
	}
	if len(seen) != len(g.nodes) {
		return fmt.Errorf("%w: draft outside the root graph", records.ErrInvalid)
	}
	return nil
}

func (g *recordGraph) edit(local endpoint, dst records.Ref, add bool) error {
	b, _ := g.t.cat.RelationBinding(local.anchor.Object, local.field)
	owner, target := local.anchor, dst
	if b.Reversed {
		owner, target = dst, local.anchor
	}
	e := endpoint{owner, b.OwnerField}
	// Clearing a whole endpoint must not silently unlink a row hidden from this actor.
	if !g.isNew(dst) {
		if err := g.t.readableTarget(dst); err != nil {
			return err
		}
	}
	if b.Reversed {
		fresh := g.nodes[owner.ID] != nil && g.nodes[owner.ID].create
		if !records.WritableField(g.t.cat, g.t.actor, owner.Object, b.OwnerField, fresh) {
			return records.ErrForbidden
		}
		act := "update"
		if fresh {
			act = "create"
		}
		if err := g.t.allow(owner.Object, act); err != nil {
			return err
		}
		if !fresh {
			if err := g.t.checkAccess(owner, act, []string{b.OwnerField}); err != nil {
				return err
			}
		}
	}
	g.changed[owner] = true
	if b.InverseField != "" {
		g.changed[target] = true
	}
	if b.OwnerCardinality == "one" || b.OwnerCardinality == "parent" {
		old := g.single[e]
		if add {
			if old.ID != "" && old != target {
				return fmt.Errorf("%w: conflicting assignments to %s", records.ErrInvalid, b.OwnerField)
			}
			g.single[e] = target
		} else if old.ID == "" {
			g.single[e] = records.Ref{}
		}
	} else {
		pair := edge{e, target}
		if old, ok := g.edges[pair]; ok && old != add {
			return fmt.Errorf("%w: inconsistent inverse endpoints", records.ErrInvalid)
		}
		g.edges[pair] = add
	}
	return nil
}

func (g *recordGraph) write() error {
	if err := g.checkRelationMutations(true); err != nil {
		return err
	}
	t := g.t
	if err := g.writeRecords(); err != nil {
		return err
	}
	for ep, v := range g.single {
		if g.isNew(ep.anchor) {
			continue
		}
		b, _ := t.cat.RelationBinding(ep.anchor.Object, ep.field)
		if b.InverseField != "" {
			old, err := t.members(ep.anchor, ep.field)
			if err != nil {
				return err
			}
			for _, other := range old {
				if !g.isNew(other) {
					if err := t.readableTarget(other); err != nil {
						return err
					}
				}
				g.changed[other] = true
			}
		}
		var target any
		if v.ID != "" {
			target = v.ID
		}
		if _, err := t.Exec(t.ctx, "UPDATE "+objectTable(ep.anchor.Object)+" SET "+attr(ep.field+"Id")+"=$2 WHERE id=$1", ep.anchor.ID, target); err != nil {
			return err
		}
	}
	for pair, add := range g.edges {
		table := edgeTable(pair.owner.anchor.Object, pair.owner.field)
		stmt := "DELETE FROM " + table + " WHERE source_id=$1 AND target_id=$2"
		if add {
			stmt = "INSERT INTO " + table + "(id,source_id,target_id) VALUES(pg_catalog.gen_random_uuid(),$1,$2)"
		}
		if _, err := t.Exec(t.ctx, stmt, pair.owner.anchor.ID, pair.target.ID); err != nil {
			return err
		}
	}
	if err := g.authorizeResult(); err != nil {
		return err
	}
	if err := g.checkRelationMutations(false); err != nil {
		return err
	}
	for scope, wanted := range g.scopes {
		actual, err := t.members(scope.anchor, scope.field)
		if err != nil {
			return err
		}
		if len(actual) != len(wanted) {
			return fmt.Errorf("%w: inconsistent relation %s", records.ErrInvalid, scope.field)
		}
		set := map[records.Ref]bool{}
		for _, r := range wanted {
			set[r] = true
		}
		for _, r := range actual {
			if !set[r] {
				return fmt.Errorf("%w: conflicting relation %s", records.ErrInvalid, scope.field)
			}
		}
	}
	for ref := range g.changed {
		if err := t.requireRelations(ref); err != nil {
			if g.nodes[ref.ID] == nil && errors.Is(err, records.ErrInvalid) {
				return records.ErrInvalid
			}
			return err
		}
		if !g.isNew(ref) {
			if err := t.bump(ref); err != nil {
				return err
			}
		}
	}
	return nil
}

func (t *recordTx) requireRelations(ref records.Ref) error {
	o := t.defs.Objects[ref.Object]
	for key := range o.Relations {
		if !records.UnconditionallyRequired(o.Fields[key]) {
			continue
		}
		targets, err := t.members(ref, key)
		if err != nil {
			return err
		}
		if len(targets) == 0 {
			return &records.FieldError{Object: ref.Object, ID: ref.ID, Field: key, Reason: "requires a target"}
		}
	}
	return nil
}
func (t *recordTx) bump(ref records.Ref) error {
	if ref.Object == "User" {
		// Membership lives outside the account row. Version the inverse endpoint
		// without changing the actor, timestamps, or credentials on the User.
		_, err := t.Exec(t.ctx, "INSERT INTO "+lifecycle+"(id,version) VALUES($1,2) ON CONFLICT(id) DO UPDATE SET version="+lifecycle+".version+1", ref.ID)
		return err
	}
	if _, err := t.Exec(t.ctx, "UPDATE "+lifecycle+" SET version=version+1 WHERE id=$1", ref.ID); err != nil {
		return err
	}
	return t.audit(ref)
}
func (g *recordGraph) isNew(ref records.Ref) bool {
	return g.nodes[ref.ID] != nil && g.nodes[ref.ID].create
}
