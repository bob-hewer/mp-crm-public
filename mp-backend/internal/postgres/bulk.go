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
// live lease before processing the input so a competing worker cannot reclaim
// it during a slow record transaction.
func (r *RecordRepository) CreateBulkPage(ctx context.Context, p access.Principal, object string, j jobs.Job, rows []map[string]any, step jobs.Step) (jobs.Step, error) {
	if _, ok := humanPrincipal(p); !ok || p.SubjectID != j.SubjectID {
		return jobs.Step{}, access.ErrInvalidCredential
	}
	if j.Group != bulk.Group || j.Kind != bulk.ImportKind || !records.ValidID(j.ID) || !metadata.ValidObjectKey(object) || len(rows) < 1 || len(rows) > 100 || step.Committed || step.Processed != int64(len(rows)) {
		return jobs.Step{}, jobs.ErrInvalid
	}
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	committed := step
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := reserveJobFinish(ctx, t.Tx, j); err != nil {
			return err
		}
		if err := t.allow(object, "create"); err != nil {
			return err
		}
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		for i, values := range rows {
			if err := t.createImportedRecord(object, values); err != nil {
				return jobs.AtRow(j.Processed+int64(i)+1, recordError(err))
			}
		}
		if t.pendingRoles {
			var err error
			committed, err = bulk.AwaitRolePublication(step)
			if err != nil {
				return err
			}
			t.deferRolePublication = true
		}
		return finishReservedJobTx(ctx, t.Tx, j, committed)
	})
	if err != nil {
		return jobs.Step{}, err
	}
	return committed, nil
}

func (t *recordTx) createImportedRecord(object string, values map[string]any) error {
	root := records.Node{Object: object, ID: records.NewID(), Values: values}
	graph, err := records.CommandGraph(t.cat, root, nil)
	if err != nil {
		return err
	}
	if _, err := t.persistGraph(graph); err != nil {
		return err
	}
	// The importer must still be able to read the created row under its
	// final ownership and group membership. No display values are returned.
	return t.checkAccess(graph.Root().Ref(), "read", nil)
}

// Publication is idempotent and acknowledges the pending role identities in
// SQL. A lost job acknowledgement can safely run this continuation again.
func (r *RecordRepository) PublishBulkRoles(ctx context.Context) error {
	if r.publishRoles == nil {
		return records.ErrUnavailable
	}
	if err := r.publishRoles(ctx); err != nil {
		return &rolePublicationError{cause: err}
	}
	return nil
}
