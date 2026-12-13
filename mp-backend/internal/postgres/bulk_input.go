package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"io"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
)

// StageBulkImport consumes a completed local spool. The queue entry and all
// immutable pages become visible together. An active duplicate owns its
// input. A terminal duplicate already discarded it. Neither needs a copy.
func (r *RecordRepository) StageBulkImport(ctx context.Context, p access.Principal, object string, req jobs.Request, want int, next bulk.InputPages) (jobs.Job, error) {
	if _, ok := humanPrincipal(p); !ok || p.SubjectID != req.SubjectID {
		return jobs.Job{}, access.ErrInvalidCredential
	}
	if req.Group != bulk.Group || req.Kind != bulk.ImportKind || want < 1 || next == nil {
		return jobs.Job{}, jobs.ErrInvalid
	}
	var j jobs.Job
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow(object, "create"); err != nil {
			return err
		}
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		if err := t.checkSheetImport(object, req.Payload); err != nil {
			return err
		}
		var err error
		j, err = EnqueueJobTx(ctx, t.Tx, req)
		if err != nil || j.State != "queued" && j.State != "running" {
			return err
		}
		var staged bool
		if err = t.QueryRow(ctx, `SELECT EXISTS(SELECT FROM mpcrm_jobs.import_pages WHERE job_id=$1)`, j.ID).Scan(&staged); err != nil || staged {
			return err
		}
		i := 0
		n, err := t.CopyFrom(ctx, pgx.Identifier{"mpcrm_jobs", "import_pages"}, []string{"job_id", "ordinal", "data"}, pgx.CopyFromFunc(func() ([]any, error) {
			page, err := next()
			if errors.Is(err, io.EOF) {
				return nil, nil
			}
			if err != nil {
				return nil, err
			}
			if len(page) < 2 || len(page) > bulk.MaxBytes {
				return nil, jobs.ErrInvalid
			}
			index := i
			i++
			return []any{j.ID, index, page}, nil
		}))
		if err != nil {
			return err
		}
		if n != int64(want) {
			return jobs.ErrInvalid
		}
		return nil
	})
	if err != nil {
		return jobs.Job{}, err
	}
	return j, nil
}

// The reader cannot select another job's source through a payload or path.
// A current claim and the live initiating user must both authorize the page.
func (r *RecordRepository) BulkImportPage(ctx context.Context, p access.Principal, object string, j jobs.Job, index int) (json.RawMessage, error) {
	if _, ok := humanPrincipal(p); !ok || p.SubjectID != j.SubjectID {
		return nil, access.ErrInvalidCredential
	}
	if j.Group != bulk.Group || j.Kind != bulk.ImportKind || index < 0 {
		return nil, jobs.ErrInvalid
	}
	var page json.RawMessage
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := LockJobTx(ctx, t.Tx, j); err != nil {
			return err
		}
		if err := t.allow(object, "create"); err != nil {
			return err
		}
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		err := t.QueryRow(ctx, `SELECT i.data FROM mpcrm_jobs.import_pages i JOIN mpcrm_jobs.jobs j ON j.id=i.job_id WHERE j.id=$1 AND j.subject_id=$2 AND j.group_id=$3 AND j.kind=$4 AND i.ordinal=$5`, j.ID, p.SubjectID, bulk.Group, bulk.ImportKind, index).Scan(&page)
		if errors.Is(err, pgx.ErrNoRows) {
			return records.ErrNotFound
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return page, nil
}
