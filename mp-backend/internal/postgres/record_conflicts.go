package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// Queue entries can combine values from multiple people and have no owner or
// group of their own. Never infer access from one of the candidate records.
func (t *recordTx) allowConflictReview(object string) error {
	if err := lockAdministrator(t.ctx, t.Tx, t.actor, records.ErrForbidden); err != nil {
		return err
	}
	return t.allow(object, "read")
}

func (r *RecordRepository) ListConflicts(ctx context.Context, p access.Principal, object string, resolved bool, limit, offset int) ([]records.UpsertConflict, error) {
	if limit < 1 || limit > records.MaxRequestRecords || offset < 0 {
		return nil, records.ErrInvalid
	}
	var out []records.UpsertConflict
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allowConflictReview(object); err != nil {
			return err
		}
		condition := "resolved_at IS NULL"
		if resolved {
			condition = "resolved_at IS NOT NULL"
		}
		rows, err := t.Query(ctx, "SELECT id::text,actor::text,reason,created_at,values,resolved_at,coalesce(target_id::text,'') FROM "+upsertConflicts+" WHERE object_key=$1 AND "+condition+" ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3", object, limit, offset)
		if err != nil {
			return err
		}
		defer rows.Close()
		out = make([]records.UpsertConflict, 0, limit)
		for rows.Next() {
			var item records.UpsertConflict
			var raw []byte
			if err := rows.Scan(&item.ID, &item.ActorID, &item.Reason, &item.CreatedAt, &raw, &item.ResolvedAt, &item.TargetID); err != nil {
				return err
			}
			item.Values, err = jsonutil.ParseObject(raw)
			if err != nil {
				return err
			}
			// A later metadata publication may hide an input. Preserve the submitted
			// payload for audit but do not expose retired or hidden fields to the UI.
			for name := range item.Values {
				if !t.visibleConflictInput(object, name) {
					delete(item.Values, name)
				}
			}
			out = append(out, item)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (t *recordTx) visibleConflictInput(object, name string) bool {
	field, ok := t.cat.RecordInputField(object, name)
	if !ok || !records.ReadableField(t.cat, t.actor, object, field) {
		return false
	}
	// A collection is one wire value. Check all of its stored roles before
	// returning any item, including the ID and type of a polymorphic link.
	_, ft, _ := t.cat.RecordField(object, field)
	for _, a := range ft.Attributes {
		if a.Storage != "derived" && !t.cat.AttributeUse(object, field+a.Suffix).Visible {
			return false
		}
	}
	return true
}

// Apply only the reviewed patch. The immutable input remains available after
// resolution. A failed patch or a stale version leaves the queue entry open.
func (r *RecordRepository) ResolveConflict(ctx context.Context, p access.Principal, object, id string, target records.VersionedID, values map[string]any) (records.Row, error) {
	if !records.ValidID(id) || !records.ValidID(target.ID) || target.Version < 1 || values == nil {
		return records.Row{}, records.ErrInvalid
	}
	var result records.Row
	err := r.runMutation(ctx, p, object, func(t *recordTx) error {
		if err := t.allowConflictReview(object); err != nil {
			return err
		}
		var resolved bool
		err := t.QueryRow(ctx, "SELECT resolved_at IS NOT NULL FROM "+upsertConflicts+" WHERE id=$1 AND object_key=$2 FOR UPDATE", id, object).Scan(&resolved)
		if errors.Is(err, pgx.ErrNoRows) {
			return records.ErrNotFound
		}
		if err != nil {
			return err
		}
		if resolved {
			return records.ErrConflict
		}
		if len(values) == 0 {
			// Explicitly keeping a reviewed card (including after a separate merge)
			// must not run write hooks or advance its version.
			ref := records.Ref{Object: object, ID: target.ID}
			if err := t.checkVersion(ref, target.Version); err != nil {
				return err
			}
			result, err = t.read(ref)
		} else {
			pinned := RecordRepository{transaction: t}
			result, err = pinned.Update(ctx, p, object, target.ID, records.Change{Version: target.Version, Values: values})
		}
		if err != nil {
			return err
		}
		_, err = t.Exec(ctx, "UPDATE "+upsertConflicts+" SET resolved_at=transaction_timestamp(),resolved_by=$2,target_id=$3 WHERE id=$1", id, p.SubjectID, target.ID)
		return err
	})
	if err != nil {
		return records.Row{}, err
	}
	return result, nil
}
