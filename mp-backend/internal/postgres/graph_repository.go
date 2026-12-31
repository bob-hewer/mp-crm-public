package postgres

import (
	"context"
	"errors"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// WithGraphRules returns a repository with the same store and published
// bindings. Rules never change on a repository already serving requests.
func (r *RecordRepository) WithGraphRules(rules records.GraphRules) *RecordRepository {
	cp := *r
	cp.rules = rules
	return &cp
}

// WriteGraph has its own commit boundary. HTTP commands inside Replay use
// persistGraph within the owning transaction, including receipt persistence.
func (r *RecordRepository) WriteGraph(ctx context.Context, p iam.Principal, g *records.Graph) (map[records.Ref]records.Row, error) {
	if g == nil || g.Root() == nil || r.transaction != nil {
		return nil, records.ErrInvalid
	}
	var rows map[records.Ref]records.Row
	err := r.runMutation(ctx, p, g.Root().Ref().Object, func(t *recordTx) error {
		saved, err := t.persistGraph(g)
		if err != nil {
			return err
		}
		rows, err = t.readGraph(saved)
		return err
	})
	if err != nil {
		return nil, err
	}
	return rows, nil
}

func (t *recordTx) authorizeGraphNode(rec *records.Record) error {
	if err := t.authorizeGraphAccess(rec); err != nil {
		return err
	}
	if rec.IsDraft() {
		return nil
	}
	return t.checkVersion(rec.Ref(), rec.Version())
}

func (t *recordTx) authorizeGraphAccess(rec *records.Record) error {
	ref := rec.Ref()
	if !t.reservationWriteAllowed(ref.Object, ref.ID) {
		return records.ErrForbidden
	}
	if rec.IsDraft() {
		return t.allow(ref.Object, "create")
	}
	return t.checkAccess(ref, "update", nil)
}

// Pass rules the authorized database projection for each existing identity.
// An internal client cannot forge original values by constructing a Row.
func (t *recordTx) workingGraph(input *records.Graph) (*records.Graph, error) {
	var result *records.Graph
	for _, source := range input.Records() {
		if err := t.authorizeGraphNode(source); err != nil {
			return nil, err
		}
		row := records.Row{ID: source.Ref().ID}
		if !source.IsDraft() {
			var err error
			row, err = t.read(source.Ref())
			if err != nil {
				return nil, err
			}
		}
		var node *records.Record
		var err error
		if result == nil {
			result, err = records.NewGraphWithRoots(t.cat, source.Ref().Object, row, input.RootCount())
			if err == nil {
				node = result.Root()
			}
		} else {
			node, err = result.Track(source.Ref().Object, row)
		}
		if err != nil {
			return nil, err
		}
		if err = node.Assign(source.Assignments()); err != nil {
			return nil, err
		}
	}
	for _, e := range input.MembershipEdits() {
		if err := result.EditMembership(e.Anchor, e.Field, e.Target, e.Add); err != nil {
			return nil, err
		}
	}
	return result, nil
}

// Return the graph after rules have run. The caller owns the response
// projection and must check read access even when no response is needed.
func (t *recordTx) persistGraph(input *records.Graph) (*records.Graph, error) {
	return t.newGraph(input.Root().Ref()).persistGraph(input)
}

func (g *recordGraph) persistGraph(input *records.Graph) (*records.Graph, error) {
	t := g.t
	if input.Revision() != t.cat.Digest() {
		return nil, records.ErrConflict
	}
	graph := input
	if t.rules.BeforeSave != nil {
		var err error
		graph, err = t.workingGraph(input)
		if err != nil {
			return nil, err
		}
		if err = t.rules.BeforeSave(t.ctx, t.actor, graph); err != nil {
			return nil, err
		}
		for _, submitted := range input.Records() {
			if _, kept := graph.Lookup(submitted.Ref()); !kept {
				return nil, records.ErrInvalid
			}
		}
	}
	root := graph.Root().Ref()
	graph, err := g.planGraphNodes(graph)
	if err != nil {
		return nil, err
	}
	for _, rec := range graph.Records() {
		g.nodeOrder = append(g.nodeOrder, rec.Ref().ID)
	}
	edits := graph.MembershipEdits()
	if len(edits) > maxGraphReferences {
		return nil, records.ErrInvalid
	}
	targets := make(map[records.Ref]bool, len(edits))
	for _, edit := range edits {
		targets[edit.Target] = true
	}
	if err := g.checkTargets(targets); err != nil {
		return nil, err
	}
	var touched []endpoint
	for _, e := range edits {
		ep := endpoint{e.Anchor, e.Field}
		node := g.nodes[e.Anchor.ID]
		if node == nil || node.ref != e.Anchor {
			return nil, records.ErrInvalid
		}
		if _, replaced := node.data.Relations[e.Field]; replaced {
			return nil, records.ErrInvalid
		}
		if err := g.prepareMembership(e); err != nil {
			return nil, err
		}
		touched = append(touched, ep)
	}
	if err := g.prepare(true, edits...); err != nil {
		return nil, err
	}
	if g.merge != nil {
		delete(g.changed, g.merge.source)
	}
	prior, err := g.captureRules()
	if err != nil {
		return nil, err
	}
	if g.merge != nil && g.merge.restore {
		// All restored links must satisfy the current selection predicates.
		for ep, before := range prior {
			if ep.anchor == root {
				before.links = nil
				before.requireValue = true
				prior[ep] = before
			}
		}
	}
	if err := g.writePlanned(edits...); err != nil {
		return nil, err
	}
	if g.columnRules != nil {
		if err := t.saveTaskColumnRules(root, g.columnRules); err != nil {
			return nil, err
		}
	}
	inputs := t.ruleInputs(nil)
	// The rows are staged already, but creation rules still see the incoming graph.
	inputs.writing = g
	if g.relatedCreation {
		if err := g.checkRelatedCreation(inputs); err != nil {
			return nil, err
		}
	}
	rulesErr := inputs.validateRules(prior, nil)
	if rulesErr != nil && len(records.ValidationIssues(rulesErr)) == 0 {
		return nil, rulesErr
	}
	for _, ep := range touched {
		if err := t.checkAccess(ep.anchor, "update", []string{ep.field}); err != nil {
			return nil, err
		}
		if err := t.checkRelationMutation(ep); err != nil {
			return nil, err
		}
	}
	if err := combineRequirements(rulesErr, inputs.checkColumns(g.columns, nil)); err != nil {
		return nil, g.withTaskOutcomes(inputs, err)
	}
	if err := g.finishPipelines(); err != nil {
		return nil, err
	}
	if err := g.syncCRMTasks(); err != nil {
		return nil, err
	}
	if err := g.syncTaskBoards(); err != nil {
		return nil, err
	}
	for _, hook := range g.columnWorkflows {
		change := t.trackChange(hook.ref)
		change.columnWorkflows = append(change.columnWorkflows, hook)
	}
	t.notifyGraphCommit(root)
	for _, id := range g.batchRoots {
		if id != root.ID {
			t.notifyGraphCommit(g.nodes[id].ref)
		}
	}
	return graph, nil
}

func (t *recordTx) notifyGraphCommit(root records.Ref) {
	if done := t.rules.Committed; done != nil {
		t.afterCommit = append(t.afterCommit, func() { done(t.actor, root) })
	}
}

func (g *recordGraph) planGraphNodes(graph *records.Graph) (*records.Graph, error) {
	t := g.t
	// Check every identity before returning any field diagnostics.
	for _, r := range graph.Records() {
		if err := t.authorizeGraphNode(r); err != nil {
			return nil, err
		}
	}
	graph, err := g.resolveTaskUnlinks(graph)
	if err != nil {
		return nil, err
	}
	graph, err = t.taskPlacements(graph)
	if err != nil {
		return nil, err
	}
	// Internal graph callers may reuse the submitted edits if this
	// transaction fails. Apply defaults to a detached graph on this path too.
	if t.defaultError != nil {
		return nil, t.defaultError
	}
	for _, node := range graph.Records() {
		if node.IsDraft() && len(t.defaults[node.Ref().Object]) != 0 {
			graph = graph.Clone()
			if g.generated, err = t.applyDefaults(graph); err != nil {
				return nil, err
			}
			break
		}
	}
	graph, err = g.prepareColumns(graph)
	if err != nil {
		return nil, err
	}
	return graph, g.decodeGraphNodes(graph)
}

func (g *recordGraph) decodeGraphNodes(graph *records.Graph) error {
	t := g.t
	values, err := t.decoder.ValidateGraph(graph, t.actor)
	if err != nil {
		if !errors.Is(err, records.ErrInvalid) {
			return err
		}
		validation := err
		for _, problem := range records.ValidationIssues(validation) {
			ref := records.Ref{Object: problem.Object, ID: problem.ID}
			r, ok := graph.Lookup(ref)
			if !ok {
				return records.ErrInvalid
			}
			// A misspelled field supplied by this caller discloses no stored
			// value. For real fields, verify access on the addressed row.
			if _, _, ok := t.cat.RecordField(ref.Object, problem.Field); !ok {
				continue
			}
			if err := t.checkGraphFields(graph, r, []string{problem.Field}); err != nil {
				return err
			}
		}
		// Reuse the collected details, never a partial input.
		return validation
	}
	var tags tagEdits
	for _, rec := range graph.Records() {
		ref := rec.Ref()
		data := values[ref]
		fields := t.writtenFields(ref.Object, data)
		if err := t.checkGraphFields(graph, rec, fields); err != nil {
			return err
		}
		tags.add(rec, t.cat.TagField(ref.Object))
		if g.createCRMRoot && ref == g.root && rec.IsDraft() {
			data.Columns["isCrmRoot"] = true
		}
		g.nodes[ref.ID] = &plannedRecord{ref: ref, create: rec.IsDraft(), data: data}
		if err := g.checkStageAssignment(g.nodes[ref.ID]); err != nil {
			return err
		}
		if rec.IsDraft() || len(data.Values) > 0 || g.columnRules != nil && g.root == ref {
			g.changed[ref] = true
		}
	}
	return t.validateTags(tags)
}

func (t *recordTx) readGraph(graph *records.Graph) (map[records.Ref]records.Row, error) {
	out := map[records.Ref]records.Row{}
	byObject := map[string][]string{}
	for _, node := range graph.Records() {
		ref := node.Ref()
		byObject[ref.Object] = append(byObject[ref.Object], ref.ID)
	}
	for object, ids := range byObject {
		rows, err := t.readMany(object, ids)
		if err != nil {
			return nil, err
		}
		if len(rows) != len(ids) {
			return nil, records.ErrNotFound
		}
		for _, row := range rows {
			out[records.Ref{Object: object, ID: row.ID}] = row
		}
	}
	return out, nil
}
