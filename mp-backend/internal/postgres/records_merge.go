package postgres

import (
	"context"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

var errMergePreview = errors.New("roll back merge preview")

// Preview exercises the ordinary graph and database checks, but
// discards the entire transaction and all after-commit notifications.
func (r *RecordRepository) Merge(ctx context.Context, p access.Principal, object string, cmd records.MergeCommand) (records.MergeResult, error) {
	if !records.ValidID(cmd.Source.ID) || !records.ValidID(cmd.Target.ID) || cmd.Target.ID == cmd.Source.ID || cmd.Target.Version < 1 || cmd.Source.Version < 1 || r.transaction != nil {
		return records.MergeResult{}, records.ErrInvalid
	}
	if object == "Role" || object == "User" || object == "Group" {
		return records.MergeResult{}, records.ErrForbidden
	}
	var out records.MergeResult
	err := r.runMutation(ctx, p, object, func(t *recordTx) error {
		result, err := t.mergeRecords(object, cmd)
		if err != nil {
			return err
		}
		out = result
		if err := t.exposeTagNames(object, out.Source, out.Target, records.Row{Values: out.SuggestedValues}); err != nil {
			return err
		}
		if !cmd.Confirm {
			return errMergePreview
		}
		return nil
	})
	if err != nil && !errors.Is(err, errMergePreview) {
		return records.MergeResult{}, err
	}
	return out, nil
}

type mergePlan struct {
	source        records.Ref
	restore       bool
	sourceDeleted bool
	inactive      map[metadata.RelationBinding][]string
	required      map[metadata.RelationBinding][]string
}

type mergeCard struct {
	records.Row
	deleted bool
}

func (t *recordTx) mergeCard(ref records.Ref, version int64) (mergeCard, error) {
	row, err := t.read(ref)
	deleted := errors.Is(err, records.ErrNotFound)
	if deleted {
		rows, e := t.trashRows(ref.Object, ref.ID, records.ListOptions{Limit: 1})
		if e != nil {
			return mergeCard{}, e
		}
		if len(rows) == 0 {
			return mergeCard{}, records.ErrNotFound
		}
		row = rows[0].Row
		err = t.checkAccess(ref, "restore", nil)
	}
	if err != nil {
		return mergeCard{}, err
	}
	if version != row.Version {
		return mergeCard{}, records.ErrVersionConflict
	}
	return mergeCard{row, deleted}, nil
}

// Lock both authorized identities in deterministic order. Creation times
// must come from storage even if the actor cannot project audit fields.
func (t *recordTx) mergePair(object string, cmd records.MergeCommand) (mergeCard, mergeCard, error) {
	a, err := t.mergeCard(records.Ref{Object: object, ID: cmd.Target.ID}, cmd.Target.Version)
	if err != nil {
		return a, mergeCard{}, err
	}
	b, err := t.mergeCard(records.Ref{Object: object, ID: cmd.Source.ID}, cmd.Source.Version)
	if err != nil {
		return a, b, err
	}
	if a.deleted && b.deleted {
		return a, b, records.ErrConflict
	}
	rows, err := t.Query(t.ctx, "SELECT o.id::text FROM "+objectTable(object)+" o JOIN "+lifecycle+" l USING(id) WHERE o.id IN ($1,$2) AND l.cascade_id IS NULL ORDER BY o."+attr("createdAt")+",o.id FOR UPDATE OF l", a.ID, b.ID)
	if err != nil {
		return a, b, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return a, b, err
	}
	if len(ids) != 2 {
		return a, b, records.ErrConflict
	}
	if ids[0] != a.ID {
		// A preview can orient an unordered pair. Never silently reinterpret a
		// patch or a confirmation against a different survivor.
		if cmd.Confirm || len(cmd.Values) > 0 {
			return a, b, records.ErrConflict
		}
		a, b = b, a
	}
	return a, b, nil
}

func (t *recordTx) mergeRecords(object string, cmd records.MergeCommand) (records.MergeResult, error) {
	var out records.MergeResult
	target, source, err := t.mergePair(object, cmd)
	if err != nil {
		return out, err
	}
	keeper := records.Ref{Object: object, ID: target.ID}
	other := records.Ref{Object: object, ID: source.ID}
	if err = t.checkAccess(keeper, "update", nil); err != nil {
		return out, err
	}
	if err = t.checkAccess(other, "delete", nil); err != nil {
		return out, err
	}
	suggested, err := t.mergeSuggestions(object, target.Row, source.Row)
	if err != nil {
		return out, err
	}
	values := cmd.Values
	if values == nil {
		values = suggested
	} else {
		values, err = t.acceptTagNames(object, values)
		if err != nil {
			return out, err
		}
	}
	// Inverse assignments would conflict with the incoming links the server moves.
	for attr := range values {
		field, _ := t.cat.RecordInputField(object, attr)
		if binding, ok := t.cat.RelationBinding(object, field); ok && binding.Reversed {
			return out, records.ErrInvalid
		}
	}
	g := t.newGraph(keeper)
	plan := &mergePlan{source: other, restore: target.deleted, sourceDeleted: source.deleted, required: map[metadata.RelationBinding][]string{}}
	g.merge = plan
	if err = g.prepareMerge(); err != nil {
		return out, err
	}
	links, err := t.mergeLinks(object, other.ID, keeper.ID, plan)
	if err != nil {
		return out, err
	}
	hidden := map[string]bool{}
	for _, ids := range plan.inactive {
		for _, id := range ids {
			hidden[id] = true
		}
	}
	linked := len(links) + len(hidden)
	if linked > records.MaxRelated {
		return out, records.ErrConflict
	}
	out = records.MergeResult{
		Target: target.Row, Source: source.Row, SuggestedValues: suggested, Linked: linked,
		TargetWasTrashed: target.deleted, SourceWasTrashed: source.deleted,
	}
	input, err := records.CommandGraph(t.cat, records.Node{Object: object, ID: target.ID, Version: target.Version, Values: values}, links)
	if err != nil {
		return out, err
	}
	// A single graph lets the transferred orders see the final customer
	// attributes. Validation and hooks run once for the complete operation.
	if _, err = g.persistGraph(input); err != nil {
		return out, t.mergeError(err, keeper, links)
	}
	result, err := t.readRecord(keeper, true)
	if err != nil {
		return out, err
	}
	if cmd.Confirm {
		if _, err = t.Exec(t.ctx, "INSERT INTO "+recordMerges+"(object_key,actor,source_id,target_id,source_version,target_version,linked) VALUES($1,$2,$3,$4,$5,$6,$7)", object, t.actor.SubjectID, source.ID, target.ID, source.Version, target.Version, linked); err != nil {
			return out, err
		}
		out.Target = result
		out.Applied = true
	}
	return out, nil
}

// Preserve field diagnostics on authorized nodes. A graph may also touch an
// invisible inverse owner, whose identity and rules must remain private.
func (t *recordTx) mergeError(err error, keeper records.Ref, links []records.Node) error {
	if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
		return records.ErrConflict
	}
	problems := records.ValidationIssues(err)
	if len(problems) == 0 {
		return err
	}
	var joined []error
	for i := range problems {
		p := &problems[i]
		ref := records.Ref{Object: p.Object, ID: p.ID}
		if ref != keeper && !slices.ContainsFunc(links, func(n records.Node) bool { return n.Object == ref.Object && n.ID == ref.ID }) {
			return records.ErrConflict
		}
		if !records.ReadableField(t.cat, t.actor, ref.Object, p.Field) || t.checkAccess(ref, "read", []string{p.Field}) != nil {
			return records.ErrConflict
		}
		p.CausedBy = append(p.CausedBy, records.IssueCause{Object: keeper.Object, ID: keeper.ID, Action: "merge"})
		joined = append(joined, p)
	}
	return errors.Join(joined...)
}

func (t *recordTx) mergeSuggestions(object string, target, source records.Row) (map[string]any, error) {
	graph, err := records.NewGraph(t.cat, object, target)
	if err != nil {
		return nil, err
	}
	fields, _ := t.cat.RecordFields(object)
	for _, key := range fields {
		if !records.WritableField(t.cat, t.actor, object, key, false) {
			continue
		}
		binding, relation := t.cat.RelationBinding(object, key)
		if relation && binding.Reversed {
			continue
		}
		left, known, err := records.ReadFieldValue(t.cat, object, key, target.Values)
		if err != nil {
			return nil, err
		}
		if !known || !left.Empty() {
			continue
		}
		right, known, err := records.ReadFieldValue(t.cat, object, key, source.Values)
		if err != nil {
			return nil, err
		}
		if !known || right.Empty() {
			continue
		}
		ref := graph.Root().Ref()
		if err = t.checkAccess(ref, "update", []string{key}); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			return nil, err
		}
		if relation {
			if err = t.checkRelationMutation(endpoint{ref, key}); err != nil {
				if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
					continue
				}
				return nil, err
			}
			// A dormant or redacted link can appear empty. Check stored counts
			// before proposing a replacement, without fetching hidden identities.
			table, owner, member := relationStorage(binding)
			sql := "SELECT COUNT(" + member + ") FILTER (WHERE " + owner + "=$1), COUNT(" + member + ") FILTER (WHERE " + owner + "=$2) FROM " + table + " WHERE " + owner + " IN ($1,$2)"
			var storedLeft, storedRight int
			if err := t.QueryRow(t.ctx, sql, target.ID, source.ID).Scan(&storedLeft, &storedRight); err != nil {
				return nil, err
			}
			refs := right.References()
			if storedLeft != 0 || storedRight != len(refs) {
				continue
			}
			if err = graph.SetLinks(ref, key, refs...); err != nil {
				return nil, err
			}
		} else {
			_, typ, _ := t.cat.RecordField(object, key)
			for k := range typ.RecordInputKeys(key) {
				if err = graph.Root().Assign(map[string]any{k: source.Values[k]}); err != nil {
					return nil, err
				}
			}
		}
	}
	return graph.Root().Assignments(), nil
}

func (g *recordGraph) prepareMerge() error {
	t, m := g.t, g.merge
	object := g.root.Object
	g.changed[g.root] = true
	if !m.sourceDeleted {
		// A merge permanently removes the source outside the trash planner.
		if object == "TaskBoard" && t.hasBoardOwners() {
			if err := t.checkTaskBoardRemoval([]string{m.source.ID}, nil); err != nil {
				return err
			}
		}
		required, err := t.lifecyclePeers(object, []string{m.source.ID}, map[string]int64{m.source.ID: 1}, g, false)
		if err != nil {
			return err
		}
		m.required = required
	}
	if m.restore {
		required, err := t.lifecyclePeers(object, []string{g.root.ID}, map[string]int64{g.root.ID: 1}, g, true)
		if err != nil {
			return err
		}
		for b, ids := range required {
			m.required[b] = append(m.required[b], ids...)
		}
		// The typed row rejoins the unique indexes only after the final patch.
		// Read its reactivated lifecycle under the same row and field grants.
		t.mergeRestoreObject = object
		if _, err = t.Exec(t.ctx, "UPDATE "+lifecycle+" SET deleted_at=NULL WHERE id=$1", g.root.ID); err != nil {
			return err
		}
	}
	return nil
}

// Do this only after loading every baseline for rules and hooks. This avoids
// removing the source from an authorized read during planning.
func (g *recordGraph) releaseMergeKeys() error {
	source := g.merge.source
	_, err := g.t.Exec(g.t.ctx, "UPDATE "+objectTable(source.Object)+" SET "+schema.TrashColumn+"=TRUE WHERE id=$1", source.ID)
	return err
}

func (g *recordGraph) finishMerge(touched map[endpoint]bool) error {
	t, m := g.t, g.merge
	// A hook or a supplied outgoing value must not reattach the card we
	// are about to delete. Such a link would silently disappear during purge.
	for _, target := range g.single {
		if target == m.source {
			return records.ErrConflict
		}
	}
	for pair, add := range g.edges {
		if add && pair.target == m.source {
			return records.ErrConflict
		}
	}
	delete(g.changed, m.source)
	for ep := range touched {
		if ep.anchor == m.source {
			delete(touched, ep)
		}
	}
	for ref := range g.changed {
		touched[endpoint{ref, ""}] = true
	}
	if err := g.redirectInactive(); err != nil {
		return err
	}
	if _, err := t.purgeLocked(m.source.Object, []string{m.source.ID}, false); err != nil {
		return err
	}
	if m.restore {
		t.mergeRestoreObject = ""
		if err := t.checkRestoredValues(g.root.Object, []string{g.root.ID}, nil); err != nil {
			return err
		}
		if err := t.auditRecords(g.root.Object, []string{g.root.ID}, "restore"); err != nil {
			var cause *pgconn.PgError
			if errors.As(err, &cause) && cause.Code == "23505" {
				return records.ErrRestoreUnique
			}
			return err
		}
	}
	for b, ids := range m.required {
		if err := t.requireMembers(b, ids); err != nil {
			return err
		}
	}
	return nil
}
