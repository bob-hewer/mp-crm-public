package postgres

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
)

const (
	TrashRetentionKind  = "trash_retention"
	retentionScheduleID = "9c443445-b575-4293-8360-8a425d721e70"
	retentionPageSize   = 100
	retentionCron       = "0 3 * * *"
)

// EnsureTrashRetention installs one system schedule. Preserve next_run across
// restarts so the normal scheduler can coalesce missed occurrences.
func (r *JobRepository) EnsureTrashRetention(ctx context.Context) error {
	return r.ensureMaintenance(ctx, retentionScheduleID)
}

type retentionCursor struct {
	DeletedAt time.Time `json:"deletedAt"`
	ID        string    `json:"id"`
}

// RunTrashRetention uses a system-owned lease, never an administrator's
// identity. Neither a request nor a scheduled payload supplies IDs or ages.
func (r *RecordRepository) RunTrashRetention(ctx context.Context, j jobs.Job) (jobs.Step, error) {
	if j.Group != bulk.Group || j.Kind != TrashRetentionKind || j.SubjectID != "" || j.ScheduleID != retentionScheduleID || j.CreatedAt.IsZero() {
		return jobs.Step{}, jobs.ErrPermanent
	}
	var cursor retentionCursor
	if len(j.Checkpoint) > 0 && (json.Unmarshal(j.Checkpoint, &cursor) != nil || !records.ValidID(cursor.ID) || cursor.DeletedAt.IsZero()) {
		return jobs.Step{}, jobs.ErrPermanent
	}
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	var step jobs.Step
	err := r.runMutation(ctx, access.Principal{}, "", func(t *recordTx) error {
		if err := reserveJobFinish(ctx, t.Tx, j); err != nil {
			return err
		}
		var err error
		step, err = t.retentionPage(j.CreatedAt, cursor)
		if err != nil {
			return err
		}
		return finishReservedJobTx(ctx, t.Tx, j, step)
	})
	if err != nil {
		return jobs.Step{}, err
	}
	step.Committed = true
	return step, nil
}

func (t *recordTx) retentionPage(start time.Time, after retentionCursor) (jobs.Step, error) {
	args := []any{start, retentionPageSize}
	// Cap the age at the database clock as well as the start of this run.
	// Hours avoid shifts across daylight saving transitions.
	stmt := `SELECT i.object_key,l.deleted_at,l.id::text FROM ` + lifecycle + ` l JOIN ` + accountIdentities + ` i USING(id)
 WHERE i.object_key NOT IN ('Role','User') AND l.deleted_at<=least($1::timestamptz,statement_timestamp())-interval '2400 hours'`
	if after.ID != "" {
		stmt += " AND (l.deleted_at,l.id)>($3,$4)"
		args = append(args, after.DeletedAt, after.ID)
	}
	rows, err := t.Query(t.ctx, stmt+" ORDER BY l.deleted_at,l.id LIMIT $2 FOR UPDATE OF l SKIP LOCKED", args...)
	if err != nil {
		return jobs.Step{}, err
	}
	grouped := map[string][]string{}
	var object string
	var last retentionCursor
	tag, err := pgx.ForEachRow(rows, []any{&object, &last.DeletedAt, &last.ID}, func() error {
		if t.cat.ObjectUse(object).Visible {
			grouped[object] = append(grouped[object], last.ID)
		}
		return nil
	})
	if err != nil {
		return jobs.Step{}, err
	}
	step := jobs.Step{Done: tag.RowsAffected() < retentionPageSize}
	if !step.Done {
		step.Checkpoint, err = json.Marshal(last)
		if err != nil {
			return jobs.Step{}, err
		}
	}
	for _, object := range sortedKeys(grouped) {
		n, err := t.purgeLocked(object, grouped[object], true)
		if err != nil {
			return jobs.Step{}, err
		}
		step.Processed += n
	}
	return step, nil
}
