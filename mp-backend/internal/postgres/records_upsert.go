package postgres

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

var _ records.UpsertRepository = (*RecordRepository)(nil)

// A unique violation after an empty lookup can mean a concurrent writer won.
// Only this path may request one new snapshot. Never retry a generic 23505.
var errUpsertRace = errors.New("unique key claimed during upsert")

// Both new requests and saved receipts require a live integration credential
// with both scopes. Only the chosen write needs its corresponding row grants.
func (t *recordTx) allowUpsert(object string) error {
	if t.actor.KeyID == "" || object == "User" {
		return records.ErrForbidden
	}
	if err := t.allow(object, "read"); err != nil {
		return err
	}
	key := [2]string{object, "upsert"}
	if t.permissions[key] {
		return nil
	}
	if err := authorizePrincipal(t.ctx, t.Tx, t.actor, iam.RecordWriteScope); err != nil {
		return err
	}
	t.permissions[key] = true
	return nil
}

// Resolve the complete keys in the transaction that persists the graph.
// The graph still owns validation, row permissions and the final read.
func (r *RecordRepository) Upsert(ctx context.Context, p access.Principal, object string, submitted map[string]any) (records.UpsertResult, error) {
	var result records.UpsertResult
	var retried bool
	err := r.runMutation(ctx, p, object, func(t *recordTx) error {
		if err := t.allowUpsert(object); err != nil {
			return err
		}
		values, tags, err := t.prepareTagNames(object, submitted, true)
		if err != nil {
			return err
		}
		matches, err := t.duplicateMatches(object, values, "", true)
		if err != nil {
			return err
		}
		targets := map[string]int64{}
		for _, match := range matches {
			targets[match.ID] = match.Version
		}
		var reason records.ConflictReason
		if len(targets) > 1 {
			reason = records.MultipleMatches
		} else if len(targets) == 1 {
			changed, err := t.upsertContactChanged(object, values, matches)
			if err != nil {
				return err
			}
			if changed {
				reason = records.ContactMismatch
			}
		}
		if reason == "" {
			ref := records.Ref{Object: object}
			if len(targets) == 0 {
				ref.ID = records.NewID()
			} else {
				ref.ID = matches[0].ID
			}
			row, err := t.saveUpsert(ref, targets[ref.ID], values, tags)
			if err == nil {
				result = records.UpsertResult{Row: &row}
				return nil
			}
			var field *records.FieldError
			if !errors.As(err, &field) || field.Object != object || field.ID != ref.ID || (field.Code != "unique" && field.Code != "relation_occupied") {
				return err
			}
			// Replay reserves its receipt in the outer transaction. Repeating
			// the lookup there also needs a fresh snapshot.
			if len(targets) == 0 && !retried && !t.retriedUpsert {
				retried = true
				return errUpsertRace
			}
			reason = records.KeyOccupied
		}
		if err := t.checkConflictAccess(object, values, targets); err != nil {
			return err
		}
		raw, err := json.Marshal(submitted)
		if err != nil {
			return records.ErrInvalid
		}
		result = records.UpsertResult{}
		return t.QueryRow(ctx, `INSERT INTO `+upsertConflicts+`(actor,object_key,values,reason)
 VALUES ($1,$2,$3::jsonb,$4) RETURNING id::text`, t.actor.SubjectID, object, raw, reason).Scan(&result.ConflictID)
	})
	if err != nil {
		return records.UpsertResult{}, err
	}
	return result, nil
}

// An ambiguous request has no selected destination. Admit it only if the
// caller could submit all the fields for creation or for every candidate.
func (t *recordTx) checkConflictAccess(object string, values map[string]any, targets map[string]int64) error {
	check := func(id string, version int64) error {
		node := records.Node{Object: object, ID: id, Version: version, Values: values}
		graph, err := records.CommandGraph(t.cat, node, nil)
		if err != nil {
			return err
		}
		rec := graph.Root()
		ref := rec.Ref()
		if err := t.authorizeGraphNode(rec); err != nil {
			return err
		}
		d := t.decisions[object]
		mask, err := t.proposedScopes(graph, ref, rec.IsDraft(), d, d.RequiredScopes("read")|d.RequiredScopes("create")|d.RequiredScopes("update")|d.RequiredScopes("assign")|d.RequiredScopes("relate"))
		if err != nil {
			return err
		}
		if !d.Permits("read", mask, "") {
			return records.ErrForbidden
		}
		in, _, issues, err := t.previewDraftNode(rec, values, mask)
		if err != nil {
			return err
		}
		if len(issues) > 0 {
			return records.ErrInvalid
		}
		if err := t.checkGraphFields(graph, rec, t.writtenFields(object, in)); err != nil {
			return err
		}
		total := 0
		if err := t.checkDraftRelations(graph, rec, in, mask, &total); err != nil {
			return err
		}
		refs := map[records.Ref]bool{}
		for _, members := range in.Relations {
			for _, member := range members {
				refs[member] = true
			}
		}
		return t.newGraph(ref).checkTargets(refs)
	}
	if len(targets) != 1 {
		err := check(records.NewID(), 0)
		if err == nil {
			return nil
		}
		if !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
			return err
		}
		if len(targets) == 0 {
			return records.ErrForbidden
		}
	}
	for _, id := range sortedKeys(targets) {
		if err := check(id, targets[id]); err != nil {
			return err
		}
	}
	return nil
}

// A uniqueness violation aborts its PostgreSQL transaction. Roll back the
// graph, including identity allocation, before storing the original input.
func (t *recordTx) saveUpsert(ref records.Ref, version int64, values map[string]any, tags *records.TagCatalog) (records.Row, error) {
	var row records.Row
	child := *t
	child.history = t.cloneHistory()
	err := pgx.BeginFunc(t.ctx, t.Tx, func(sp pgx.Tx) error {
		child.Tx = sp
		if tags != nil {
			if err := child.saveTags(*child.tags, *tags); err != nil {
				return err
			}
		}
		var err error
		row, err = child.newGraph(ref).saveChange(records.Change{Values: values, Version: version})
		return err
	})
	// Publish the in-memory effects only after RELEASE SAVEPOINT succeeds.
	// The outer transaction flushes the journal once, together with the receipt.
	if err == nil {
		t.tags = child.tags
		t.history = child.history
		t.afterCommit = child.afterCommit
		t.pendingRoles = child.pendingRoles
	}
	return row, err
}

// Matching one key must not silently overwrite a different person's
// contact. A key used to find the row has already passed this comparison.
func (t *recordTx) upsertContactChanged(object string, values map[string]any, matches []records.DuplicateMatch) (bool, error) {
	contacts := map[string]any{}
	for field, v := range values {
		kind := t.defs.Objects[object].Fields[field].Type
		if v != nil && (kind == "phone" || kind == "email") {
			contacts[field] = v
		}
	}
	for _, hit := range matches {
		for _, field := range hit.Fields {
			delete(contacts, field)
		}
	}
	if len(contacts) == 0 {
		return false, nil
	}
	ref := records.Ref{Object: object, ID: matches[0].ID}
	input, err := t.decoder.DecodeDraftValues(t.actor, ref, contacts, false)
	if err != nil {
		return false, err
	}
	plan := t.baseSelection(object)
	plan.fields = map[string]bool{}
	for field := range contacts {
		plan.fields[field] = true
	}
	plan.from += " AND o.id=" + addArg(&plan.args, ref.ID)
	rows, err := t.loadSelection(object, &plan, false)
	if err != nil {
		return false, err
	}
	if len(rows) != 1 {
		return false, records.ErrNotFound
	}
	changed := false
	for field, value := range input.Columns {
		stored, readable := rows[0].Values[field]
		if !readable {
			return false, records.ErrForbidden
		}
		// Stored scalar contacts already use the same normalized write codec.
		if stored != nil && stored != "" && value != nil && value != "" && stored != value {
			changed = true
		}
	}
	return changed, nil
}
