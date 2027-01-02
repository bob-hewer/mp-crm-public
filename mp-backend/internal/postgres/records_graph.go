package postgres

import (
	"cmp"
	"context"
	"errors"
	"maps"
	"slices"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
)

type plannedRecord struct {
	ref             records.Ref
	create          bool
	trashed         bool
	data            records.Input
	trackCompletion bool
}
type endpoint struct {
	anchor records.Ref
	field  string
}
type edge struct {
	owner  endpoint
	target records.Ref
}

func (ep endpoint) symmetricTaskLink() bool {
	return ep.anchor.Object == "Task" && ep.field == "relatedTasks"
}

// Each assignment is a replacement of one logical endpoint. Compile both
// directions to the owning FK or edge table and verify each supplied endpoint
// again against the final graph. No traversal commits intermediate rows.
type recordGraph struct {
	preview         *records.Graph
	relatedCreation bool
	generated       map[records.Ref][]string
	columnWorkflows []columnWorkflow
	columns         []columnChange
	columnRules     *records.ColumnRules
	listResolution  *records.AssignmentResolution
	createCRMRoot   bool
	mayLeaveList    bool
	successorDelta  bool
	transition      *pipelines.Transition
	transitionGraph *pipelines.Model
	ruleEdits       map[endpoint][]endpoint
	relationScopes  relationScopes
	merge           *mergePlan
	batchRoots      []string
	t               *recordTx
	root            records.Ref
	nodes           map[string]*plannedRecord
	scopes          map[endpoint][]records.Ref
	baselines       map[endpoint][]records.Ref
	single          map[endpoint]records.Ref
	edges           map[edge]bool
	appended        map[endpoint][]records.Ref
	nodeOrder       []string
	changed         map[records.Ref]bool
	readable        map[records.Ref]bool
}

func (t *recordTx) newGraph(root records.Ref) *recordGraph {
	return &recordGraph{
		t: t, root: root, nodes: map[string]*plannedRecord{}, scopes: map[endpoint][]records.Ref{},
		baselines: map[endpoint][]records.Ref{}, single: map[endpoint]records.Ref{}, edges: map[edge]bool{}, appended: map[endpoint][]records.Ref{},
		changed: map[records.Ref]bool{}, readable: map[records.Ref]bool{},
	}
}

func (g *recordGraph) baseline(ep endpoint) ([]records.Ref, error) {
	return g.readBaseline(ep, 0)
}

// Fetch at most one member beyond the command budget. An oversized
// replacement is rejected before planning any writes, never truncated.
func (g *recordGraph) readBaseline(ep endpoint, limit int) ([]records.Ref, error) {
	if g.isNew(ep.anchor) {
		return nil, nil
	}
	if members, known := g.baselines[ep]; known {
		return members, nil
	}
	b, ok := g.t.cat.RelationBinding(ep.anchor.Object, ep.field)
	if !ok {
		return nil, records.ErrInvalid
	}
	rows, err := g.t.readMembers([]string{ep.anchor.ID}, b, nil, limit)
	members := rows[ep.anchor.ID]
	if err != nil {
		return nil, err
	}
	if limit > 0 && len(members) >= limit {
		return nil, fieldIssue(ep, "relation_limit")
	}
	g.baselines[ep] = members
	return members, nil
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
	return r.save(ctx, p, records.Ref{Object: obj, ID: cmd.ID}, cmd)
}
func (r *RecordRepository) Update(ctx context.Context, p iam.Principal, obj, id string, cmd records.Change) (records.Row, error) {
	if cmd.ID != "" || cmd.Version < 1 {
		return records.Row{}, records.ErrInvalid
	}
	return r.save(ctx, p, records.Ref{Object: obj, ID: id}, cmd)
}
func (r *RecordRepository) save(ctx context.Context, p iam.Principal, root records.Ref, cmd records.Change) (records.Row, error) {
	if !records.ValidID(root.ID) || len(cmd.Related) > records.MaxRelated {
		return records.Row{}, records.ErrInvalid
	}
	var result records.Row
	err := r.runMutation(ctx, p, root.Object, func(t *recordTx) error {
		change, err := t.acceptTagChange(root.Object, cmd)
		if err != nil {
			return err
		}
		plan := t.newGraph(root)
		plan.columnRules = cmd.ColumnRules
		if resolution := cmd.AssignmentResolution; resolution != nil {
			if root.Object != "TaskList" || cmd.Version < 1 || len(cmd.Related) > 0 || resolution.Revision == "" ||
				resolution.AssigneeID != "" && !records.ValidID(resolution.AssigneeID) {
				return records.ErrInvalid
			}
			plan.listResolution = resolution
		}
		plan.mayLeaveList = root.Object == "TaskList" && change.Version > 0 && len(change.Related) == 0 &&
			len(change.Values) == 1 && change.Values["members"] != nil
		if cmd.BookingBacklog && root.Object != "Task" {
			return records.ErrInvalid
		}
		result, err = plan.saveChange(change)
		if err == nil && cmd.Rebook != nil {
			if root.Object != "Task" || cmd.Version == 0 || cmd.Values["assigneeId"] == nil || cmd.BookingBacklog {
				return records.ErrInvalid
			}
			t.trackChange(root).rebook = cmd.Rebook
		}
		if err == nil && cmd.BookingBacklog {
			t.trackChange(root).bookingBacklog = true
		}
		return err
	})
	if err != nil {
		return records.Row{}, err
	}
	return result, nil
}

func (plan *recordGraph) saveChange(cmd records.Change) (records.Row, error) {
	t, root := plan.t, plan.root
	g, err := records.CommandGraph(t.cat, records.Node{Object: root.Object, ID: root.ID, Version: cmd.Version, Values: cmd.Values}, cmd.Related)
	if err != nil {
		return records.Row{}, err
	}
	plan.relatedCreation = len(cmd.Related) > 0
	if _, err := plan.persistGraph(g); err != nil {
		return records.Row{}, err
	}
	result, err := t.readRecord(root, cmd.Version > 0)
	if plan.mayLeaveList && errors.Is(err, records.ErrNotFound) {
		// Acknowledge only the submitted identity and its new version.
		return records.Row{ID: root.ID, Version: cmd.Version + 1, Values: map[string]any{}}, nil
	}
	if err != nil {
		return records.Row{}, err
	}
	return result, t.exposeTagNames(root.Object, result)
}

const maxGraphReferences = 2048

func (g *recordGraph) prepare(checkConnectivity bool, edits ...records.MembershipEdit) error {
	neighbors := graphNeighbors{}
	// Only the batch command can nominate additional roots. Hook-created
	// nodes still need an actual link to an authorized selected record.
	for _, id := range g.batchRoots {
		neighbors.connect(g.root.ID, id)
	}
	for _, edit := range edits {
		if target := g.nodes[edit.Target.ID]; target != nil && target.ref == edit.Target && edit.Add {
			neighbors.connect(edit.Anchor.ID, edit.Target.ID)
		}
	}
	total := len(edits)
	targets := map[records.Ref]bool{}
	var replacements []records.MembershipEdit
	var retained []records.MembershipEdit
	ids := g.nodeOrder
	if len(ids) != len(g.nodes) {
		ids = sortedKeys(g.nodes)
	}
	for _, id := range ids {
		node := g.nodes[id]
		if err := g.pairContacts(node, edits); err != nil {
			return err
		}
		for _, key := range sortedKeys(node.data.Relations) {
			wanted := node.data.Relations[key]
			ep := endpoint{node.ref, key}
			budget := maxGraphReferences - total
			if len(wanted) > budget {
				return fieldIssue(ep, "relation_limit")
			}
			total += len(wanted)
			g.scopes[ep] = wanted
			// An explicit null also clears the physical FK when the target is
			// in the trash. A collection replacement covers active members only.
			if len(wanted) == 0 && !node.create {
				b, _ := g.t.cat.RelationBinding(node.ref.Object, key)
				if !b.Reversed && (b.OwnerCardinality == "one" || b.OwnerCardinality == "parent") {
					if _, planned := g.single[ep]; !planned {
						g.single[ep] = records.Ref{}
					}
					g.changed[node.ref] = true
				}
			}
			before, err := g.readBaseline(ep, budget+1)
			if err != nil {
				return err
			}
			if !slices.Equal(before, wanted) {
				g.changed[node.ref] = true
				g.touchRuleInput(ep, ep)
			}
			prev, after := map[records.Ref]bool{}, map[records.Ref]bool{}
			for _, ref := range before {
				prev[ref] = true
			}
			for _, ref := range wanted {
				if after[ref] {
					return records.ErrInvalid
				}
				after[ref] = true
				targets[ref] = true
				if tracked := g.nodes[ref.ID]; tracked != nil {
					if tracked.ref != ref {
						return records.ErrInvalid
					}
					neighbors.connect(id, ref.ID)
				}
			}
			for _, ref := range before {
				if !after[ref] {
					total++
					if total > maxGraphReferences {
						return fieldIssue(ep, "relation_limit")
					}
					targets[ref] = true
					replacements = append(replacements, records.MembershipEdit{Anchor: node.ref, Field: key, Target: ref})
				}
			}
			for _, ref := range wanted {
				e := records.MembershipEdit{Anchor: node.ref, Field: key, Target: ref, Add: true}
				if prev[ref] {
					retained = append(retained, e)
				} else {
					replacements = append(replacements, e)
				}
			}
		}
	}
	if err := g.checkTargets(targets); err != nil {
		return err
	}
	if err := g.loadRelationScopes(targets, true); err != nil {
		return err
	}
	for _, e := range replacements {
		if err := g.edit(endpoint{e.Anchor, e.Field}, e.Target, e.Add); err != nil {
			return err
		}
	}
	for _, e := range retained {
		if err := g.t.checkOtherWith(g.relationScopes, endpoint{e.Anchor, e.Field}, e.Target, false); err != nil {
			return err
		}
	}
	if checkConnectivity {
		return g.checkConnectivity(neighbors)
	}
	return nil
}

// Authorize the existence, lifecycle and row scope of every target before
// applying an addition or removing any previously linked member.
func (g *recordGraph) checkTargets(targets map[records.Ref]bool) error {
	existing := map[string][]string{}
	for ref := range targets {
		if g.readable[ref] {
			continue
		}
		if g.isNew(ref) {
			if err := g.t.allow(ref.Object, "read"); err != nil {
				return err
			}
		} else {
			existing[ref.Object] = append(existing[ref.Object], ref.ID)
		}
	}
	for _, object := range sortedKeys(existing) {
		if err := g.t.checkReadableTargets(object, existing[object]); err != nil {
			return err
		}
	}
	for ref := range targets {
		g.readable[ref] = true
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
	if !g.isNew(dst) && !g.readable[dst] {
		if err := g.t.readableTarget(dst); err != nil {
			return err
		}
	}
	field, err := g.t.oppositeWriteField(local, dst)
	if err != nil {
		return err
	}
	if field != "" {
		fresh := g.isNew(dst)
		if !records.WritableField(g.t.cat, g.t.actor, dst.Object, field, fresh) {
			return records.ErrForbidden
		}
		act := "update"
		if fresh {
			act = "create"
		}
		if err := g.t.allow(dst.Object, act); err != nil {
			return err
		}
		if !fresh {
			if err := g.t.checkAccessWith(g.relationScopes, dst, act, []string{field}); err != nil {
				return err
			}
		}
	}
	if add {
		g.appendMember(local, dst)
		if key := b.InverseFor(dst.Object); key != "" {
			g.appendMember(endpoint{dst, key}, local.anchor)
		} else if e.symmetricTaskLink() {
			g.appendMember(endpoint{target, e.field}, owner)
		}
	}
	g.touchRuleInput(e, local)
	g.changed[owner] = true
	binding, _ := g.t.cat.RelationBinding(owner.Object, b.OwnerField)
	if key := binding.InverseFor(target.Object); key != "" {
		g.touchRuleInput(endpoint{target, key}, local)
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
	} else if !g.planEdge(edge{e, target}, add) {
		return fieldIssue(local, "conflicting_relation")
	} else if e.symmetricTaskLink() {
		g.touchRuleInput(endpoint{target, e.field}, local)
		g.changed[target] = true
	}
	return nil
}

// Both task cards expose the same writable collection. Plan both directions
// together so ordinary edge readers, previews and history see the same peers.
// Explicit submissions from both cards coalesce in the transaction's edge map.
func (g *recordGraph) planEdge(pair edge, add bool) bool {
	if old, ok := g.edges[pair]; ok && old != add {
		return false
	}
	if pair.owner.symmetricTaskLink() {
		if pair.target == pair.owner.anchor {
			return false
		}
		g.edges[edge{endpoint{pair.target, pair.owner.field}, pair.owner.anchor}] = add
	}
	g.edges[pair] = add
	return true
}

type relationPlan struct {
	fks       map[metadata.RelationBinding][]endpoint
	touched   map[endpoint]bool
	deltas    membershipDeltas
	submitted map[endpoint]endpoint
}

// Unlinking keeps both records. A future delete-on-unlink option would be
// separate from cascading on record deletion. In either case the flag belongs
// to the endpoint that would be deleted. Compare its active members on this
// relation before and after the entire command, so replacing the last link
// never triggers deletion while the old foreign key is temporarily clear.
func (g *recordGraph) planRelations(edits ...records.MembershipEdit) (relationPlan, error) {
	if err := g.checkRelationMutations(true); err != nil {
		return relationPlan{}, err
	}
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
	fks := make(map[metadata.RelationBinding][]endpoint)
	for _, ep := range sortedEndpoints(g.single) {
		b, _ := g.t.cat.RelationBinding(ep.anchor.Object, ep.field)
		fks[b] = append(fks[b], ep)
	}
	for binding, owners := range fks {
		if err := g.loadFKBaselines(binding, owners); err != nil {
			return relationPlan{}, err
		}
	}
	submitted, err := g.planFKs(touched, deltas)
	if err != nil {
		return relationPlan{}, err
	}
	for pair := range g.edges {
		touched[pair.owner] = true
		b, _ := g.t.cat.RelationBinding(pair.owner.anchor.Object, pair.owner.field)
		if key := b.InverseFor(pair.target.Object); key != "" {
			touched[endpoint{pair.target, key}] = true
		}
	}
	return relationPlan{fks: fks, touched: touched, deltas: deltas, submitted: submitted}, nil
}

func (g *recordGraph) writePlanned(edits ...records.MembershipEdit) error {
	plan, err := g.planRelations(edits...)
	if err == nil {
		err = g.captureHistory(plan.touched)
	}
	if err == nil {
		err = g.releaseTrashedOwners(plan)
	}
	if err != nil {
		return err
	}
	t := g.t
	if g.merge != nil && !g.merge.sourceDeleted {
		if err := g.releaseMergeKeys(); err != nil {
			return err
		}
	}
	// Release exactly the FK columns this command is moving. Occupied FKs on
	// unrelated rows remain protected by the database's unique constraint.
	for b, owners := range plan.fks {
		if _, ok := t.uniqueFields[b.OwnerObject][b.OwnerField]; ok || t.compositeMember(b.OwnerObject, b.OwnerField, "") {
			var ids []string
			for _, ep := range owners {
				if !g.isNew(ep.anchor) {
					ids = append(ids, ep.anchor.ID)
				}
			}
			if err := t.clearFKs(b, ids); err != nil {
				return err
			}
		}
	}
	if err := g.writeRecords(); err != nil {
		return err
	}
	if err := g.writeGenerated(); err != nil {
		return err
	}
	if err := g.initializeBookingGrants(plan.touched); err != nil {
		return err
	}
	for b, owners := range plan.fks {
		if err := g.writeFKs(b, owners, plan.submitted); err != nil {
			return err
		}
	}
	// Only a standalone allowlist replacement can revoke the editor's own
	// access. Check its full authority while the locked list is still visible,
	// then apply the exact edges before verification and history capture.
	if g.mayLeaveList {
		var err error
		g.mayLeaveList, err = g.leavesSharedList()
		if err != nil {
			return err
		}
	}
	if !g.mayLeaveList {
		if err := g.writeEdges(); err != nil {
			return err
		}
	}
	if err := g.loadRelationScopes(g.changed, false); err != nil {
		return err
	}
	if err := g.authorizeResult(); err != nil {
		return err
	}
	if err := g.checkRelationMutations(false); err != nil {
		return err
	}
	if err := g.resolveListAssignments(); err != nil {
		return err
	}
	if g.mayLeaveList {
		if err := g.writeEdges(); err != nil {
			return err
		}
	}
	if err := g.writeRelationOrder(); err != nil {
		return err
	}
	if err := g.bindFiles(false); err != nil {
		return err
	}
	if err := g.verifyMembership(plan.deltas); err != nil {
		return err
	}
	if g.merge != nil {
		if err := g.finishMerge(plan.touched); err != nil {
			return err
		}
	}
	for _, node := range g.nodes {
		if node.create {
			for field := range t.defs.Objects[node.ref.Object].Relations {
				plan.touched[endpoint{node.ref, field}] = true
			}
		}
	}
	if err := t.checkRequiredEndpoints(plan.touched); err != nil {
		return err
	}
	affected := map[string][]string{}
	for ref := range g.changed {
		if !g.isNew(ref) {
			affected[ref.Object] = append(affected[ref.Object], ref.ID)
		}
	}
	for _, object := range sortedKeys(affected) {
		if err := t.bumpRecords(object, affected[object]); err != nil {
			return err
		}
	}
	return g.refreshComputations(plan.touched)
}

func (g *recordGraph) writeEdges() error {
	type batchKey struct {
		object, field string
		add           bool
	}
	type pairs struct {
		sources, targets []string
	}
	batches := map[batchKey]*pairs{}
	for pair, add := range g.edges {
		key := batchKey{pair.owner.anchor.Object, pair.owner.field, add}
		batch := batches[key]
		if batch == nil {
			batch = &pairs{}
			batches[key] = batch
		}
		batch.sources = append(batch.sources, pair.owner.anchor.ID)
		batch.targets = append(batch.targets, pair.target.ID)
	}
	for key, batch := range batches {
		table := edgeTable(key.object, key.field)
		const input = "unnest($1::text[]::uuid[], $2::text[]::uuid[]) AS link(source, target)"
		stmt := "DELETE FROM " + table + " AS e USING " + input + " WHERE e.source_id=link.source AND e.target_id=link.target"
		if key.add {
			stmt = "INSERT INTO " + table + "(id,source_id,target_id) SELECT pg_catalog.gen_random_uuid(), link.source, link.target FROM " + input
		}
		if _, err := g.t.Exec(g.t.ctx, stmt, batch.sources, batch.targets); err != nil {
			return err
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

// Inverse replacements can discover many physical owners without a
// submitted node for each. Read their old memberships in one query per FK.
func (g *recordGraph) loadFKBaselines(b metadata.RelationBinding, owners []endpoint) error {
	var ids []string
	for _, ep := range owners {
		if _, known := g.baselines[ep]; !known && !g.isNew(ep.anchor) {
			ids = append(ids, ep.anchor.ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	before, err := g.t.membersByAnchor(ids, b)
	if err != nil {
		return err
	}
	for _, id := range ids {
		g.baselines[endpoint{records.Ref{Object: b.OwnerObject, ID: id}, b.OwnerField}] = before[id]
	}
	return nil
}

func (g *recordGraph) planFKs(touched map[endpoint]bool, deltas membershipDeltas) (map[endpoint]endpoint, error) {
	t := g.t
	submitted := map[endpoint]endpoint{}
	priorTargets := map[records.Ref]bool{}
	for ep, next := range g.single {
		b, _ := t.cat.RelationBinding(ep.anchor.Object, ep.field)
		touched[ep] = true
		address := ep
		if key := b.InverseFor(next.Object); key != "" && next.ID != "" {
			inverse := endpoint{next, key}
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
		old, err := g.baseline(ep)
		if err != nil {
			return nil, err
		}
		for _, prior := range old {
			if prior == next {
				continue
			}
			if key := b.InverseFor(prior.Object); key != "" {
				oldEndpoint := endpoint{prior, key}
				// Changing the owning FK explicitly releases its previous target.
				// An inverse addition alone cannot take a child from another parent.
				if next.ID != "" && address != ep {
					if !g.explicitRemoval(deltas, oldEndpoint, ep.anchor) && !g.explicitRemoval(deltas, ep, prior) {
						return nil, fieldIssue(address, "relation_occupied")
					}
				}
				priorTargets[prior] = true
				g.changed[prior] = true
				touched[oldEndpoint] = true
			}
		}
	}
	if err := g.checkTargets(priorTargets); err != nil {
		return nil, err
	}
	return submitted, nil
}

func (g *recordGraph) verifyReplacements(members func(endpoint) ([]records.Ref, error)) error {
	for _, scope := range sortedEndpoints(g.scopes) {
		actual, err := members(scope)
		if err != nil {
			return err
		}
		wanted := g.scopes[scope]
		if len(actual) != len(wanted) {
			return fieldIssue(scope, "conflicting_relation")
		}
		set := make(map[records.Ref]bool, len(wanted))
		for _, ref := range wanted {
			set[ref] = true
		}
		for _, ref := range actual {
			if !set[ref] {
				return fieldIssue(scope, "conflicting_relation")
			}
		}
	}
	return nil
}

func (g *recordGraph) verifyMembership(deltas membershipDeltas) error {
	t := g.t
	if err := g.verifyReplacements(t.endpointMembers); err != nil {
		return err
	}
	for scope, wanted := range g.scopes {
		for _, ref := range wanted {
			if err := g.checkFinalInverse(scope, ref); err != nil {
				return err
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
func sortedEndpoints[V any](endpoints map[endpoint]V) []endpoint {
	return slices.SortedFunc(maps.Keys(endpoints), func(a, b endpoint) int {
		return cmp.Or(cmp.Compare(a.anchor.Object, b.anchor.Object), cmp.Compare(a.anchor.ID, b.anchor.ID), cmp.Compare(a.field, b.field))
	})
}

func (t *recordTx) endpointMembers(ep endpoint) ([]records.Ref, error) {
	return t.members(ep.anchor, ep.field)
}

func (t *recordTx) checkRequiredEndpoints(touched map[endpoint]bool) error {
	if len(touched) < 2 {
		return t.checkRequiredRelations(touched, t.endpointMembers, t.canAddressRelation)
	}
	// A single inverse clear can leave many mandatory owners empty. Batch
	// both the membership check and the independent diagnostic visibility.
	groups := map[metadata.RelationBinding][]endpoint{}
	for ep := range touched {
		if !records.UnconditionallyRequired(t.defs.Objects[ep.anchor.Object].Fields[ep.field]) {
			continue
		}
		b, ok := t.cat.RelationBinding(ep.anchor.Object, ep.field)
		if !ok {
			return records.ErrInvalid
		}
		groups[b] = append(groups[b], ep)
	}
	if len(groups) == 0 {
		return nil
	}
	members := map[endpoint][]records.Ref{}
	visible := map[endpoint]bool{}
	for b, endpoints := range groups {
		ids := make([]string, len(endpoints))
		for i, ep := range endpoints {
			ids[i] = ep.anchor.ID
		}
		current, err := t.membersByAnchor(ids, b)
		if err != nil {
			return err
		}
		missing := ids[:0]
		for _, ep := range endpoints {
			members[ep] = current[ep.anchor.ID]
			if len(members[ep]) == 0 {
				missing = append(missing, ep.anchor.ID)
			}
		}
		if len(missing) == 0 {
			continue
		}
		object, field := endpoints[0].anchor.Object, endpoints[0].field
		scopes, err := t.readableTrackedRows(object, missing)
		if err != nil {
			return err
		}
		for id, mask := range scopes {
			visible[endpoint{records.Ref{Object: object, ID: id}, field}] = t.relationIdentityVisible(object, field, mask)
		}
	}
	return t.checkRequiredRelations(touched,
		func(ep endpoint) ([]records.Ref, error) { return members[ep], nil },
		func(ep endpoint) (bool, error) { return visible[ep], nil })
}

func (t *recordTx) canAddressRelation(ep endpoint) (bool, error) {
	visible, err := t.readableTrackedRows(ep.anchor.Object, []string{ep.anchor.ID})
	if err != nil {
		return false, err
	}
	mask, seen := visible[ep.anchor.ID]
	return seen && t.relationIdentityVisible(ep.anchor.Object, ep.field, mask), nil
}

func (t *recordTx) checkRequiredRelations(touched map[endpoint]bool, members func(endpoint) ([]records.Ref, error), canAddress func(endpoint) (bool, error)) error {
	var issues []error
	for _, ep := range sortedEndpoints(touched) {
		if !records.UnconditionallyRequired(t.defs.Objects[ep.anchor.Object].Fields[ep.field]) {
			continue
		}
		targets, err := members(ep)
		if err != nil {
			return err
		}
		if len(targets) != 0 {
			continue
		}
		visible, err := canAddress(ep)
		if err != nil {
			return err
		}
		if !visible {
			return records.ErrInvalid
		}
		issues = append(issues, fieldIssue(ep, "required"))
	}
	return errors.Join(issues...)
}

func (t *recordTx) requireRelation(ep endpoint) error {
	if !records.UnconditionallyRequired(t.defs.Objects[ep.anchor.Object].Fields[ep.field]) {
		return nil
	}
	targets, err := t.endpointMembers(ep)
	if err != nil {
		return err
	}
	if len(targets) == 0 {
		return fieldIssue(ep, "required")
	}
	return nil
}
func (t *recordTx) bumpRecords(object string, ids []string) error {
	if object == "User" {
		// Membership lives outside the account row. Version the inverse endpoint
		// without changing the actor, timestamps, or credentials on the User.
		_, err := t.Exec(t.ctx, "INSERT INTO "+lifecycle+"(id,version) SELECT unnest($1::text[])::uuid,2 ON CONFLICT(id) DO UPDATE SET version="+lifecycle+".version+1", ids)
		return err
	}
	if _, err := t.Exec(t.ctx, "UPDATE "+lifecycle+" SET version=version+1 WHERE id=ANY($1::text[]::uuid[])", ids); err != nil {
		return err
	}
	return t.auditRecords(object, ids, "")
}

// The typed row and lifecycle change in the same transaction. Reuse the
// audit write to release or reclaim all business keys with one statement.
func (t *recordTx) auditRecords(object string, ids []string, action string) error {
	marker := ""
	if action != "" && schema.HasTrashMarker(object) {
		marker = schema.TrashColumn + "=TRUE,"
		if action == "restore" {
			marker = schema.TrashColumn + "=NULL,"
		}
	}
	tag, err := t.Exec(t.ctx, "UPDATE "+objectTable(object)+" SET "+marker+attr("updatedAt")+"=transaction_timestamp(),"+attr("updatedById")+"=$2 WHERE id=ANY($1::text[]::uuid[])", ids, t.actor.SubjectID)
	if err == nil && tag.RowsAffected() != int64(len(ids)) {
		return records.ErrUnavailable
	}
	return err
}
func (g *recordGraph) isNew(ref records.Ref) bool {
	return g.nodes[ref.ID] != nil && g.nodes[ref.ID].ref == ref && g.nodes[ref.ID].create
}
