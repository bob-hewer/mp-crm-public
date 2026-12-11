package postgres

import (
	"cmp"
	"context"
	"errors"
	"maps"
	"slices"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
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
	var result records.Row
	err := r.run(ctx, p, func(t *recordTx) error {
		g, err := records.NewGraph(t.cat, root.Object, records.Row{ID: root.ID, Version: cmd.Version})
		if err != nil {
			return err
		}
		if err = g.Root().Assign(cmd.Values); err != nil {
			return err
		}
		for _, node := range cmd.Related {
			if !records.ValidID(node.ID) {
				return records.ErrInvalid
			}
			rec, err := g.Track(node.Object, records.Row{ID: node.ID, Version: node.Version})
			if err != nil {
				return err
			}
			if err = rec.Assign(node.Values); err != nil {
				return err
			}
		}
		rows, err := t.persistGraph(g, false)
		if err == nil {
			result = rows[root]
		}
		return err
	})
	return result, err
}

func (g *recordGraph) prepare(edits ...records.MembershipEdit) error {
	neighbors := graphNeighbors{}
	for _, edit := range edits {
		if target := g.nodes[edit.Target.ID]; target != nil && target.ref == edit.Target && edit.Add {
			neighbors.connect(edit.Anchor.ID, edit.Target.ID)
		}
	}
	total := len(edits)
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
					if !inGraph.create {
						if err := g.t.readableTarget(r); err != nil {
							return err
						}
					}
					neighbors.connect(id, r.ID)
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
				if prev[r] {
					if err := g.t.checkRetainedInverse(owner, r); err != nil {
						return err
					}
				} else {
					if err := g.edit(owner, r, true); err != nil {
						return err
					}
				}
			}
		}
	}
	return g.checkConnectivity(neighbors)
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
				return fieldIssue(local, "conflicting_relation")
			}
			g.single[e] = target
		} else if old.ID == "" {
			g.single[e] = records.Ref{}
		}
	} else {
		pair := edge{e, target}
		if old, ok := g.edges[pair]; ok && old != add {
			return fieldIssue(local, "conflicting_relation")
		}
		g.edges[pair] = add
	}
	return nil
}

func (g *recordGraph) writePlanned(edits ...records.MembershipEdit) error {
	if err := g.checkRelationMutations(true); err != nil {
		return err
	}
	t := g.t
	// Preserve the final assignments separately while releasing previously
	// occupied unique keys. Nulls in this phase are private to the transaction.
	touched := map[endpoint]bool{}
	for ep := range g.scopes {
		touched[ep] = true
	}
	deltas := membershipDeltas{}
	for _, e := range edits {
		ep := endpoint{e.Anchor, e.Field}
		touched[ep] = true
		if deltas[ep] == nil {
			deltas[ep] = map[records.Ref]bool{}
		}
		deltas[ep][e.Target] = e.Add
	}
	submitted, err := g.planFKs(touched, deltas)
	if err != nil {
		return err
	}
	// Release exactly the FK columns this command is moving. Occupied FKs on
	// unrelated rows remain protected by the database's unique constraint.
	for ep := range g.single {
		if g.isNew(ep.anchor) {
			continue
		}
		if _, ok := schema.UniqueFieldConstraint(t.cat, ep.anchor.Object, ep.field); ok {
			if err := g.writeFK(ep, records.Ref{}, submitted[ep]); err != nil {
				return err
			}
		}
	}
	if err := g.writeRecords(); err != nil {
		return err
	}
	for ep, next := range g.single {
		if err := g.writeFK(ep, next, submitted[ep]); err != nil {
			return err
		}
	}
	for pair, add := range g.edges {
		touched[pair.owner] = true
		if b, _ := t.cat.RelationBinding(pair.owner.anchor.Object, pair.owner.field); b.InverseField != "" {
			touched[endpoint{pair.target, b.InverseField}] = true
		}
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
	if err := g.verifyMembership(deltas); err != nil {
		return err
	}
	for _, node := range g.nodes {
		if node.create {
			for field := range t.defs.Objects[node.ref.Object].Relations {
				touched[endpoint{node.ref, field}] = true
			}
		}
	}
	if err := t.checkRequiredEndpoints(touched); err != nil {
		return err
	}
	for ref := range g.changed {
		if !g.isNew(ref) {
			if err := t.bump(ref); err != nil {
				return err
			}
		}
	}
	return nil
}

type membershipDeltas map[endpoint]map[records.Ref]bool

func (g *recordGraph) explicitRemoval(deltas membershipDeltas, ep endpoint, member records.Ref) bool {
	if targets, replaced := g.scopes[ep]; replaced {
		return !slices.Contains(targets, member)
	}
	add, submitted := deltas[ep][member]
	return submitted && !add
}

func (g *recordGraph) planFKs(touched map[endpoint]bool, deltas membershipDeltas) (map[endpoint]endpoint, error) {
	t := g.t
	submitted := map[endpoint]endpoint{}
	for ep, next := range g.single {
		b, _ := t.cat.RelationBinding(ep.anchor.Object, ep.field)
		touched[ep] = true
		address := ep
		if b.InverseField != "" && next.ID != "" {
			inverse := endpoint{next, b.InverseField}
			touched[inverse] = true
			if _, direct := g.scopes[ep]; !direct && !deltas[ep][next] {
				if _, ok := g.scopes[inverse]; ok {
					address = inverse
				}
				if deltas[inverse][ep.anchor] {
					address = inverse
				}
			}
		}
		submitted[ep] = address
		if g.isNew(ep.anchor) {
			continue
		}
		old, err := t.members(ep.anchor, ep.field)
		if err != nil {
			return nil, err
		}
		for _, prior := range old {
			if prior == next {
				continue
			}
			if b.InverseField != "" {
				oldEndpoint := endpoint{prior, b.InverseField}
				// Changing the owning FK explicitly releases its previous target.
				// An inverse addition alone cannot take a child from another parent.
				if next.ID != "" && address != ep {
					if !g.explicitRemoval(deltas, oldEndpoint, ep.anchor) && !g.explicitRemoval(deltas, ep, prior) {
						return nil, fieldIssue(address, "relation_occupied")
					}
				}
				if err := t.readableTarget(prior); err != nil {
					return nil, err
				}
				g.changed[prior] = true
				touched[oldEndpoint] = true
			}
		}
	}
	return submitted, nil
}

func (g *recordGraph) verifyMembership(deltas membershipDeltas) error {
	t := g.t
	for scope, wanted := range g.scopes {
		actual, err := t.members(scope.anchor, scope.field)
		if err != nil {
			return err
		}
		if len(actual) != len(wanted) {
			return fieldIssue(scope, "conflicting_relation")
		}
		set := map[records.Ref]bool{}
		for _, r := range wanted {
			if err := g.checkFinalInverse(scope, r); err != nil {
				return err
			}
			set[r] = true
		}
		for _, r := range actual {
			if !set[r] {
				return fieldIssue(scope, "conflicting_relation")
			}
		}
	}
	// Verify requested deltas as well as complete replacements, including
	// operations that were no-ops before another endpoint was edited.
	for ep, wanted := range deltas {
		b, _ := t.cat.RelationBinding(ep.anchor.Object, ep.field)
		var ids []string
		for target := range wanted {
			if err := g.checkFinalInverse(ep, target); err != nil {
				return err
			}
			if g.isNew(target) {
				if err := t.readableTarget(target); err != nil {
					return err
				}
			}
			ids = append(ids, target.ID)
		}
		actual, err := t.membersBetween([]string{ep.anchor.ID}, b, ids)
		if err != nil {
			return err
		}
		found := map[records.Ref]bool{}
		for _, r := range actual[ep.anchor.ID] {
			found[r] = true
		}
		for target, add := range wanted {
			if found[target] != add {
				return fieldIssue(ep, "conflicting_relation")
			}
		}
	}
	return nil
}

// Membership may be changed through its inverse on another row. Collect all
// visible field errors, but never let a hidden participant's identity or a
// partially redacted relation escape through validation.
func (t *recordTx) checkRequiredEndpoints(touched map[endpoint]bool) error {
	var issues []error
	for _, ep := range slices.SortedFunc(maps.Keys(touched), func(a, b endpoint) int {
		return cmp.Or(cmp.Compare(a.anchor.Object, b.anchor.Object), cmp.Compare(a.anchor.ID, b.anchor.ID), cmp.Compare(a.field, b.field))
	}) {
		err := t.requireRelation(ep)
		if err == nil {
			continue
		}
		var fe *records.FieldError
		if !errors.As(err, &fe) {
			return err
		}
		visible, err := t.readableTrackedRows(ep.anchor.Object, []string{ep.anchor.ID})
		if err != nil {
			return err
		}
		mask, seen := visible[ep.anchor.ID]
		if !seen || !t.relationIdentityVisible(ep.anchor.Object, ep.field, mask) {
			return records.ErrInvalid
		}
		issues = append(issues, fe)
	}
	return errors.Join(issues...)
}

func (t *recordTx) requireRelation(ep endpoint) error {
	if !records.UnconditionallyRequired(t.defs.Objects[ep.anchor.Object].Fields[ep.field]) {
		return nil
	}
	targets, err := t.members(ep.anchor, ep.field)
	if err != nil {
		return err
	}
	if len(targets) == 0 {
		return fieldIssue(ep, "required")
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
