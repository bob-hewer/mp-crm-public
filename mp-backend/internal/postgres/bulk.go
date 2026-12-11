package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

var _ bulk.Repository = (*RecordRepository)(nil)

func (r *RecordRepository) CanBulkRecord(ctx context.Context, p access.Principal, object, action string) error {
	if _, ok := humanPrincipal(p); !ok {
		return access.ErrInvalidCredential
	}
	if !metadata.ValidObjectKey(object) || (action != "read" && action != "create") {
		return records.ErrInvalid
	}
	return r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow(object, action); err != nil {
			return err
		}
		if action == "create" {
			return t.allow(object, "read")
		}
		return nil
	})
}

// BulkIDsAfter applies the same live policy as the record list before LIMIT.
// A UUID continuation remains meaningful when earlier rows change or disappear.
func (r *RecordRepository) BulkIDsAfter(ctx context.Context, p access.Principal, object, after string, limit int) ([]string, error) {
	if _, ok := humanPrincipal(p); !ok {
		return nil, access.ErrInvalidCredential
	}
	if !metadata.ValidObjectKey(object) || limit < 1 || limit > 100 || (after != "" && !records.ValidID(after)) {
		return nil, records.ErrInvalid
	}
	var ids []string
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		args := []any{limit}
		filter := t.scopeFilter(object, t.decisions[object], "read", &args)
		if after != "" {
			filter += " AND o.id>" + addArg(&args, after) + "::uuid"
		}
		rows, err := t.Query(ctx, "SELECT o.id::text FROM "+objectTable(object)+" o LEFT JOIN "+lifecycle+" l ON l.id=o.id WHERE "+activeClause(object)+" AND "+filter+" ORDER BY o.id LIMIT $1", args...)
		if err != nil {
			return err
		}
		ids, err = pgx.CollectRows(rows, pgx.RowTo[string])
		return err
	})
	return ids, err
}

// Creating records and yielding the lane must share a commit. Reserve the
// transition first: another worker cannot reclaim this row while the record
// transaction is alive. Validation, graph hooks or commit failure roll back
// the transition along with every record on the page.
func (r *RecordRepository) CreateBulkPage(ctx context.Context, p access.Principal, object string, j jobs.Job, rows []map[string]any, step jobs.Step) error {
	if _, ok := humanPrincipal(p); !ok || p.SubjectID != j.SubjectID {
		return access.ErrInvalidCredential
	}
	if j.Group != bulk.Group || j.Kind != bulk.ImportKind || !records.ValidID(j.ID) || !metadata.ValidObjectKey(object) || len(rows) < 1 || len(rows) > 100 || step.Committed || step.Processed != int64(len(rows)) {
		return jobs.ErrInvalid
	}
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return err
	}
	return r.run(ctx, p, func(t *recordTx) error {
		if err := FinishJobTx(ctx, t.Tx, j, step); err != nil {
			return err
		}
		if err := t.allow(object, "create"); err != nil {
			return err
		}
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		tx := &RecordRepository{transaction: t}
		for _, values := range rows {
			if _, err := tx.Create(ctx, p, object, records.Change{Values: values}); err != nil {
				return err
			}
		}
		return nil
	})
}
