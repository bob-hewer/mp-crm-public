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

// Attach the immutable ID/version arrays to the run in the same commit.
// Replaying a keyed submission returns its original snapshot, even after
// the selection token expires or has been consumed by that run.
func (r *RecordRepository) StageSheetExport(ctx context.Context, p access.Principal, q bulk.SheetExport, req jobs.Request) (jobs.Job, error) {
	if _, ok := humanPrincipal(p); !ok || p.SubjectID != req.SubjectID {
		return jobs.Job{}, access.ErrInvalidCredential
	}
	if req.Kind != bulk.ExportKind || req.Group != bulk.Group {
		return jobs.Job{}, jobs.ErrInvalid
	}
	var j jobs.Job
	err := r.runMutation(ctx, p, q.Object, func(t *recordTx) error {
		if err := t.allow(q.Object, "read"); err != nil {
			return err
		}
		schema, err := t.recordSchema(q.Object, false)
		if err != nil {
			return err
		}
		if err = q.CheckColumns(schema); err != nil {
			return err
		}
		j, err = EnqueueJobTx(ctx, t.Tx, req)
		if err != nil || j.State != "queued" {
			return err
		}
		var staged bool
		if err = t.QueryRow(ctx, `SELECT EXISTS (SELECT FROM `+recordSelections+` WHERE job_id=$1)`, j.ID).Scan(&staged); err != nil || staged {
			return err
		}
		token := q.Token
		if token != "" {
			if _, err = t.selectionSize(q.Object, records.BatchCommand{Token: token}); err != nil {
				return err
			}
		} else {
			request := records.SelectionRequest{}
			if q.Query != nil {
				request.Query = *q.Query
			}
			scoped := &RecordRepository{transaction: t}
			snapshot, err := scoped.selectRecordSet(ctx, p, q.Object, request, q.IDs)
			if err != nil {
				return err
			}
			if q.IDs != nil && snapshot.Count != int64(len(q.IDs)) {
				return records.ErrNotFound
			}
			token = snapshot.Token
		}
		_, err = t.Exec(ctx, "UPDATE "+recordSelections+" SET job_id=$1 WHERE id=$2", j.ID, token)
		return err
	})
	if err != nil {
		return jobs.Job{}, err
	}
	return j, nil
}

func (r *RecordRepository) SheetSelection(ctx context.Context, p access.Principal, j jobs.Job, object string, batch int) ([]records.VersionedID, bool, error) {
	if _, ok := humanPrincipal(p); !ok || p.SubjectID != j.SubjectID {
		return nil, false, access.ErrInvalidCredential
	}
	if j.Group != bulk.Group || j.Kind != bulk.ExportKind || j.Processed < 0 || batch < 1 || batch > records.MaxRequestRecords {
		return nil, false, jobs.ErrInvalid
	}
	var ids []records.VersionedID
	var done bool
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := LockJobTx(ctx, t.Tx, j); err != nil {
			return err
		}
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		var token, digest string
		var count, acl int64
		err := t.QueryRow(ctx, `SELECT id::text,cardinality(ids),digest,acl_revision FROM `+recordSelections+` WHERE job_id=$1 AND actor=$2 AND key_id='' AND object_key=$3 AND NOT trash`, j.ID, p.SubjectID, object).Scan(&token, &count, &digest, &acl)
		if err != nil {
			return err
		}
		live, err := recordACLRevision(ctx, t.Tx)
		if err != nil {
			return err
		}
		if digest != t.cat.Digest() || acl != live || count < j.Processed {
			return errors.Join(jobs.ErrPermanent, records.ErrConflict)
		}
		end := min(count, j.Processed+int64(batch))
		done = end == count
		ids, err = t.selectionPage(records.BatchCommand{Token: token}, j.ID, j.Processed, end)
		return err
	})
	return ids, done, err
}

// Keep one database snapshot until the complete file has been rendered. The
// private page iterator and the authorized projections use this transaction.
// No database connection is needed while sending bytes to the browser.
func (r *RecordRepository) VisitSheetResults(ctx context.Context, p access.Principal, id string, visit func(bulk.SheetSnapshot) error) error {
	if _, ok := humanPrincipal(p); !ok {
		return access.ErrInvalidCredential
	}
	return r.run(ctx, p, func(t *recordTx) error {
		var state string
		var raw json.RawMessage
		var count int64
		err := t.QueryRow(ctx, `SELECT state,payload,processed FROM mpcrm_jobs.jobs WHERE id=$1 AND subject_id=$2 AND group_id=$3 AND kind=$4 AND payload->>'format' IS NOT NULL`, id, p.SubjectID, bulk.Group, bulk.ExportKind).Scan(&state, &raw, &count)
		if err != nil {
			return err
		}
		if state != "succeeded" {
			return jobs.ErrConflict
		}
		q, err := bulk.ParseSheetExport(raw)
		if err != nil {
			return err
		}
		if err = t.allow(q.Object, "read"); err != nil {
			return err
		}
		schema, err := t.recordSchema(q.Object, false)
		if err != nil {
			return err
		}
		var number int64
		next := func() (json.RawMessage, error) {
			var data json.RawMessage
			number++
			err := t.QueryRow(ctx, `SELECT data FROM mpcrm_jobs.results WHERE job_id=$1 AND page=$2`, id, number).Scan(&data)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, io.EOF
			}
			return data, err
		}
		return visit(bulk.SheetSnapshot{Export: q, Schema: schema, Repository: &RecordRepository{transaction: t}, Next: next, Count: count})
	})
}

// The result needs the column order and format. Remove selection details and
// the original filter. The keyed job digest still protects future retries.
func discardSheetSelection(ctx context.Context, tx pgx.Tx, id string) error {
	tag, err := tx.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET payload=json_build_object('object',payload->'object','columns',payload->'columns','format',payload->'format')
 WHERE id=$1 AND group_id=$2 AND kind=$3 AND state IN ('succeeded','failed','canceled') AND payload->>'format' IS NOT NULL`, id, bulk.Group, bulk.ExportKind)
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}
	_, err = tx.Exec(ctx, "DELETE FROM "+recordSelections+" WHERE job_id=$1", id)
	return err
}
