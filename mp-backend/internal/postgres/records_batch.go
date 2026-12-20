package postgres

import (
	"context"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

var _ records.BatchRepository = (*RecordRepository)(nil)

func (r *RecordRepository) ApplyBatch(ctx context.Context, p access.Principal, object string, b records.BatchCommand) (records.BatchResult, error) {
	var result records.BatchResult
	if err := b.Validate(); err != nil {
		return result, err
	}
	if !b.RunAt.IsZero() && p.KeyID != "" {
		return result, records.ErrInvalid
	}
	err := r.runMutation(ctx, p, object, func(t *recordTx) error {
		if err := t.authorizeBatch(object, b); err != nil {
			return err
		}
		n, err := t.selectionSize(object, b)
		if err != nil {
			return err
		}
		if n == 0 || b.Mode == "atomic" && n > records.MaxRequestRecords {
			return records.ErrInvalid
		}
		result = records.BatchResult{Mode: b.Mode, Action: b.Action, Total: n}
		if b.Mode == "chunked" {
			return t.queueBatch(object, b, &result)
		}
		if err = t.applyPage(object, b, "", 0, n); err != nil {
			return err
		}
		if b.Token != "" {
			if _, err = t.Exec(ctx, "DELETE FROM "+recordSelections+" WHERE id=$1", b.Token); err != nil {
				return err
			}
		}
		result.Processed = n
		result.State = "succeeded"
		return nil
	})
	if err != nil {
		return records.BatchResult{}, err
	}
	return result, nil
}

func (t *recordTx) authorizeBatch(object string, b records.BatchCommand) error {
	if err := t.allow(object, "read"); err != nil {
		return err
	}
	if err := t.allow(object, b.Permission()); err != nil {
		return err
	}
	// Only explicitly deferred updates need scheduling permission. Recheck
	// alongside the record ACL when the worker applies the command.
	if !b.RunAt.IsZero() {
		if err := requirePublishedSettings(t.ctx, t.Tx, t.cat, t.actor, "jobs", "create", records.ErrForbidden); err != nil {
			return err
		}
	}
	if b.Action == "purge" {
		if !t.decisions[object].Admin {
			return records.ErrForbidden
		}
		if object == "Role" {
			return records.ErrInUse
		}
	}
	// Fast rejection of inaccessible keys before queuing. The graph enforces
	// role/attribute pairs and proposed row scopes again at execution time.
	for key := range b.Values {
		field, ok := t.cat.RecordInputField(object, key)
		if !ok || !records.WritableField(t.cat, t.actor, object, field, false) {
			return records.ErrInvalid
		}
		if err := t.checkFields(object, t.decisions[object], "update", metadata.PotentialScopes, []string{field}); err != nil {
			return err
		}
	}
	return nil
}

func (t *recordTx) applyPage(object string, b records.BatchCommand, jobID string, start, end int64) error {
	items, err := t.selectionPage(b, jobID, start, end)
	if err != nil {
		return err
	}
	// Scope every member before comparing versions or returning diagnostics.
	ids := make([]string, len(items))
	versions := make(map[string]int64, len(items))
	for i, item := range items {
		ids[i] = item.ID
		versions[item.ID] = item.Version
	}
	if !b.Trash() {
		if err := t.checkReadableTargets(object, ids); err != nil {
			return err
		}
	}
	switch b.Action {
	case "purge":
		return t.purgeTrash(object, versions)
	case "restore", "archive", "delete":
		return t.changeTrash(object, b.Action, versions)
	case "update":
		// A page is a single proposed graph: each explicitly selected root
		// may be disconnected, but each still passes the normal record checks.
		slices.Sort(ids)
		if len(ids) == 0 {
			return records.ErrInvalid
		}
		first := records.Row{ID: ids[0], Version: versions[ids[0]]}
		graph, err := records.NewGraphWithRoots(t.cat, object, first, len(ids))
		if err != nil {
			return err
		}
		for _, id := range ids[1:] {
			if _, err := graph.Track(object, records.Row{ID: id, Version: versions[id]}); err != nil {
				return err
			}
		}
		values, err := t.acceptTagNames(object, b.Values)
		if err != nil {
			return err
		}
		for _, node := range graph.Records() {
			if err := node.Assign(values); err != nil {
				return err
			}
		}
		plan := t.newGraph(graph.Root().Ref())
		plan.batchRoots = ids
		if _, err = plan.persistGraph(graph); err != nil {
			return err
		}
		return t.checkReadableTargets(object, ids)
	}
	return records.ErrInvalid
}
