package postgres

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records/identity"
)

func (r *JobRepository) Groups(ctx context.Context) ([]jobs.Group, error) {
	rows, err := r.db.Query(ctx, `SELECT g.id,g.cron,g.timezone,g.enabled,g.next_run,(SELECT count(*) FROM mpcrm_jobs.queues q WHERE q.group_id=g.id) FROM mpcrm_jobs.groups g ORDER BY g.id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (jobs.Group, error) {
		var g jobs.Group
		err := row.Scan(&g.ID, &g.Cron, &g.Timezone, &g.Enabled, &g.NextRun, &g.Queues)
		return g, err
	})
}

func scheduleTime(cron, zone string, enabled bool, now time.Time) (string, *time.Time, error) {
	if zone == "" {
		zone = "UTC"
	}
	if cron == "" {
		if zone != "UTC" {
			if _, err := jobs.Next("* * * * *", zone, now); err != nil {
				return "", nil, err
			}
		}
		return zone, nil, nil
	}
	next, err := jobs.Next(cron, zone, now)
	if err != nil {
		return "", nil, err
	}
	if !enabled {
		return zone, nil, nil
	}
	return zone, &next, nil
}
func (r *JobRepository) SetGroup(ctx context.Context, g jobs.GroupSettings) error {
	if r.readOnly {
		return access.ErrForbidden
	}
	return pgx.BeginFunc(ctx, r.db, func(tx pgx.Tx) error {
		var now time.Time
		if err := tx.QueryRow(ctx, `SELECT clock_timestamp() FROM mpcrm_jobs.groups WHERE id=$1 FOR NO KEY UPDATE`, g.ID).Scan(&now); err != nil {
			return jobError(err)
		}
		zone, next, err := scheduleTime(g.Cron, g.Timezone, g.Enabled, now)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE mpcrm_jobs.groups SET enabled=$2,cron=$3,timezone=$4,
 next_run=CASE WHEN (enabled,cron,timezone)=($2,$3,$4) THEN next_run ELSE $5 END,
 cutoff=CASE WHEN (enabled,cron,timezone)=($2,$3,$4) THEN cutoff END WHERE id=$1`, g.ID, g.Enabled, g.Cron, zone, next)
		return err
	})
}
func (r *JobRepository) Queues(ctx context.Context) ([]jobs.Queue, error) {
	rows, err := r.db.Query(ctx, `SELECT q.id::text,q.group_id,coalesce(j.id::text,'') FROM mpcrm_jobs.queues q LEFT JOIN mpcrm_jobs.jobs j ON j.queue_id=q.id AND j.state='running' AND j.lease_until>statement_timestamp() ORDER BY q.group_id,q.created_at,q.id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[jobs.Queue])
}
func (r *JobRepository) AddQueue(ctx context.Context, group string) (jobs.Queue, error) {
	var q jobs.Queue
	if r.readOnly {
		return q, access.ErrForbidden
	}
	err := r.db.QueryRow(ctx, `INSERT INTO mpcrm_jobs.queues(group_id) VALUES($1) RETURNING id::text,group_id`, group).Scan(&q.ID, &q.Group)
	return q, jobError(err)
}
func (r *JobRepository) Statistics(ctx context.Context) ([]jobs.Stats, error) {
	rows, err := r.db.Query(ctx, `WITH counts AS (SELECT g.id,
 count(j.id) FILTER(WHERE j.state='queued' OR (j.state='running' AND j.lease_until<=statement_timestamp())) queued,
 count(j.id) FILTER(WHERE j.state='running' AND j.lease_until>statement_timestamp()) running,
 count(j.id) FILTER(WHERE j.state='succeeded') succeeded,count(j.id) FILTER(WHERE j.state='failed') failed,count(j.id) FILTER(WHERE j.state='canceled') canceled,
 min(j.created_at) FILTER(WHERE j.state='queued' OR (j.state='running' AND j.lease_until<=statement_timestamp())) oldest
 FROM mpcrm_jobs.groups g LEFT JOIN mpcrm_jobs.jobs j ON j.group_id=g.id GROUP BY g.id)
 SELECT id,queued,running,succeeded,failed,canceled,oldest,coalesce(floor(extract(epoch FROM statement_timestamp()-oldest))::bigint,0) FROM counts ORDER BY id`)

	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[jobs.Stats])
}
func (r *JobRepository) ListJobs(ctx context.Context, f jobs.Filter) ([]jobs.Job, error) {
	if f.Limit < 0 || f.Limit > 100 || f.Offset < 0 {
		return nil, jobs.ErrInvalid
	}
	if f.Limit == 0 {
		f.Limit = 50
	}
	switch f.State {
	case "", "queued", "running", "failed", "succeeded", "canceled":
	default:
		return nil, jobs.ErrInvalid
	}
	rows, err := r.db.Query(ctx, `SELECT `+jobBaseFields+`,requested_start,
 (state IN ('queued','running') AND `+browserCancelTarget+`) IS TRUE FROM mpcrm_jobs.jobs
 WHERE ($7='' OR group_id=$7) AND ($8='' OR `+visibleJobState+`=$8) ORDER BY created_at DESC,id DESC LIMIT $9 OFFSET $10`,
		append(browserCancelArgs(r.adminSubject), f.Group, f.State, f.Limit, f.Offset)...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (jobs.Job, error) {
		var j jobs.Job
		err := row.Scan(append(jobFields(&j), &j.RunAt, &j.CanCancel)...)
		return j, jobError(err)
	})
}

const scheduleFields = `id::text,group_id,kind,subject_id,cron,timezone,enabled,payload,next_run`

func scanSchedule(row pgx.Row) (jobs.Schedule, error) {
	var s jobs.Schedule
	err := row.Scan(&s.ID, &s.Group, &s.Kind, &s.SubjectID, &s.Cron, &s.Timezone, &s.Enabled, &s.Payload, &s.NextRun)
	return s, jobError(err)
}
func (r *JobRepository) Schedules(ctx context.Context) ([]jobs.Schedule, error) {
	rows, err := r.db.Query(ctx, `SELECT id::text,group_id,kind,subject_id,cron,timezone,enabled,NULL::json,next_run FROM mpcrm_jobs.schedules ORDER BY id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (jobs.Schedule, error) { return scanSchedule(row) })
}

// Only an authenticated settings writer can reuse their existing export
// definition. Keep the private selection on the server for time-only edits.
func (r *JobRepository) LockOwnedExportSchedule(ctx context.Context, id string) (jobs.Schedule, error) {
	if r.readOnly || r.adminSubject == "" {
		return jobs.Schedule{}, access.ErrForbidden
	}
	if !identity.Valid(id) {
		return jobs.Schedule{}, jobs.ErrNotFound
	}
	return scanSchedule(r.db.QueryRow(ctx, `SELECT `+scheduleFields+` FROM mpcrm_jobs.schedules
 WHERE id=$1 AND subject_id=$2 AND group_id=$3 AND kind=$4 FOR UPDATE`, id, r.adminSubject, bulk.Group, bulk.ExportKind))
}

func (r *JobRepository) SaveSchedule(ctx context.Context, s jobs.Schedule) (jobs.Schedule, error) {
	if r.readOnly {
		return jobs.Schedule{}, access.ErrForbidden
	}
	if r.adminSubject != "" {
		if s.SubjectID != "" && r.adminSubject != s.SubjectID {
			return jobs.Schedule{}, access.ErrForbidden
		}
		s.SubjectID = r.adminSubject
	}
	if s.ID != "" && !identity.Valid(s.ID) || !jobField(s.Group, 64, false) || !jobField(s.Kind, 128, false) || !jobField(s.SubjectID, 128, true) || s.Cron == "" {
		return jobs.Schedule{}, jobs.ErrInvalid
	}
	payload, _, err := jobInput(s.Payload, false)
	if err != nil {
		return jobs.Schedule{}, err
	}
	var now time.Time
	if err := r.db.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return jobs.Schedule{}, err
	}
	zone, next, err := scheduleTime(s.Cron, s.Timezone, s.Enabled, now)
	if err != nil {
		return jobs.Schedule{}, err
	}
	args := []any{s.Group, s.Kind, s.SubjectID, s.Cron, zone, s.Enabled, payload, next}
	if s.ID == "" {
		return scanSchedule(r.db.QueryRow(ctx, `INSERT INTO mpcrm_jobs.schedules(group_id,kind,subject_id,cron,timezone,enabled,payload,next_run) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING `+scheduleFields, args...))
	}
	return scanSchedule(r.db.QueryRow(ctx, `UPDATE mpcrm_jobs.schedules SET group_id=$1,kind=$2,subject_id=$3,cron=$4,timezone=$5,enabled=$6,payload=$7,next_run=CASE WHEN (cron,timezone,enabled)=($4,$5,$6) THEN next_run ELSE $8 END WHERE id=$9 AND ($10='' OR subject_id=$10) RETURNING `+scheduleFields, append(args, s.ID, r.adminSubject)...))
}
func (r *JobRepository) DeleteSchedule(ctx context.Context, id string) error {
	if r.readOnly {
		return access.ErrForbidden
	}
	if !identity.Valid(id) {
		return jobs.ErrNotFound
	}
	// A settings administrator may stop a departed user's schedule, but
	// cannot alter another user's work or disable system maintenance.
	tag, err := r.db.Exec(ctx, `DELETE FROM mpcrm_jobs.schedules WHERE id=$1 AND ($2='' OR subject_id<>'')`, id, r.adminSubject)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return jobs.ErrNotFound
	}
	return nil
}

// Tick coalesces missed cron occurrences into one run per due schedule. It
// creates the run and moves the cursor in one transaction. Group release uses
// one cutoff for all lanes and includes runs created in this same tick.
func (r *JobRepository) Tick(ctx context.Context) error {
	return pgx.BeginFunc(ctx, r.db, func(tx pgx.Tx) error {
		var now time.Time
		if err := tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT `+scheduleFields+` FROM mpcrm_jobs.schedules WHERE enabled AND next_run<=$1 ORDER BY next_run,id LIMIT 128 FOR UPDATE SKIP LOCKED`, now)
		if err != nil {
			return err
		}
		due, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (jobs.Schedule, error) { return scanSchedule(row) })
		if err != nil {
			return err
		}
		for _, s := range due {
			next, err := jobs.Next(s.Cron, s.Timezone, now)
			if err != nil {
				return err
			}
			// Preserve the due occurrence even if another scheduler has already released
			// this group's cutoff while this schedule was locked.
			_, err = tx.Exec(ctx, `INSERT INTO mpcrm_jobs.jobs(group_id,kind,subject_id,dedup_key,payload,schedule_id,due)
                VALUES($1,$2,$3,'',$4,$5,$6)`, s.Group, s.Kind, s.SubjectID, s.Payload, s.ID, s.NextRun)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, `UPDATE mpcrm_jobs.schedules SET next_run=$2 WHERE id=$1`, s.ID, next); err != nil {
				return err
			}
		}
		rows, err = tx.Query(ctx, `SELECT id,cron,timezone FROM mpcrm_jobs.groups WHERE enabled AND next_run<=$1 ORDER BY id FOR NO KEY UPDATE SKIP LOCKED`, now)
		if err != nil {
			return err
		}
		type tickGroup struct{ ID, Cron, Timezone string }
		groups, err := pgx.CollectRows(rows, pgx.RowToStructByPos[tickGroup])
		if err != nil {
			return err
		}
		for _, g := range groups {
			next, err := jobs.Next(g.Cron, g.Timezone, now)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, `UPDATE mpcrm_jobs.groups SET cutoff=clock_timestamp(),next_run=$2 WHERE id=$1`, g.ID, next); err != nil {
				return err
			}
		}
		return nil
	})
}
